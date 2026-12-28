-- 01C.12B-1.2 (B) — Endurecimento do trigger "alert_delivery_guard" (ADITIVA: só substitui o corpo da função).
-- NÃO altera tabelas, colunas, índices, constraints nem dados. A migration 20261228000000_add_alert_delivery NÃO é editada.
--
-- O trigger protege INVARIANTES DE DADOS. Ele não autentica quem escreve: manter o mesmo claimToken numa atualização SQL
-- não prova que o autor é o dono do claim. A propriedade do claim continua sendo verificada pelas primitivas (CAS por token).
--
-- Invariantes acrescentados (OLD → NEW):
--   * maxAttempts é imutável durante todo o ciclo de vida;
--   * PROCESSING → PROCESSING: claimToken, claimedBy e claimExpiresAt não mudam (não há renovação de lease), um início de
--     tentativa existente não pode ser apagado nem refeito, e a única mudança permitida é o início (attemptStartedAt
--     NULL → valor) acompanhado de attempts + 1;
--   * attempts só cresce, em +1, exatamente quando a tentativa começa;
--   * infraFailures só cresce, em +1, quando um claim NÃO iniciado termina (PROCESSING → PENDING | FAILED);
--   * SENT exige uma tentativa iniciada; PENDING → PROCESSING nasce sem tentativa iniciada.
--
-- ROLLBACK (manual): recriar o corpo da função como na migration 20261228000000_add_alert_delivery
-- (identidade imutável, contadores não diminuem, estados terminais imutáveis, transições válidas). O trigger não muda.
CREATE OR REPLACE FUNCTION "alert_delivery_guard"() RETURNS trigger AS $$
DECLARE
  began boolean := OLD."attemptStartedAt" IS NULL AND NEW."attemptStartedAt" IS NOT NULL;
  infra_step integer;
BEGIN
  IF NEW."alertId" <> OLD."alertId" OR NEW."endpointId" <> OLD."endpointId" OR NEW."userId" <> OLD."userId"
     OR NEW."channel" <> OLD."channel" OR NEW."seq" <> OLD."seq" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'AlertDelivery identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW."maxAttempts" <> OLD."maxAttempts" THEN
    RAISE EXCEPTION 'AlertDelivery maxAttempts is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW."attempts" < OLD."attempts" OR NEW."infraFailures" < OLD."infraFailures" THEN
    RAISE EXCEPTION 'AlertDelivery counters never decrease' USING ERRCODE = '23514';
  END IF;
  IF OLD."status" IN ('SENT','FAILED','SKIPPED','CANCELLED') THEN
    RAISE EXCEPTION 'AlertDelivery in a terminal state is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW."status" <> OLD."status" AND NOT (
       (OLD."status" = 'PENDING' AND NEW."status" IN ('PROCESSING','CANCELLED'))
    OR (OLD."status" = 'PROCESSING' AND NEW."status" IN ('PENDING','SENT','FAILED','CANCELLED'))) THEN
    RAISE EXCEPTION 'Invalid AlertDelivery transition % -> %', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;

  -- Claim estável: nada do claim pode ser trocado, apagado ou refeito enquanto a linha continua em PROCESSING.
  IF OLD."status" = 'PROCESSING' AND NEW."status" = 'PROCESSING' THEN
    IF NEW."claimToken" IS DISTINCT FROM OLD."claimToken" OR NEW."claimedBy" IS DISTINCT FROM OLD."claimedBy" THEN
      RAISE EXCEPTION 'AlertDelivery claim ownership is immutable while PROCESSING' USING ERRCODE = '23514';
    END IF;
    IF NEW."claimExpiresAt" IS DISTINCT FROM OLD."claimExpiresAt" THEN
      RAISE EXCEPTION 'AlertDelivery lease cannot be changed while PROCESSING' USING ERRCODE = '23514';
    END IF;
    IF OLD."attemptStartedAt" IS NOT NULL AND NEW."attemptStartedAt" IS DISTINCT FROM OLD."attemptStartedAt" THEN
      RAISE EXCEPTION 'AlertDelivery started attempt cannot be erased or restarted' USING ERRCODE = '23514';
    END IF;
  END IF;

  -- attempts: +1 exatamente quando a tentativa começa (attemptStartedAt NULL -> valor); em qualquer outro caso, inalterado.
  IF (NEW."attempts" - OLD."attempts") <> (CASE WHEN began THEN 1 ELSE 0 END) THEN
    RAISE EXCEPTION 'AlertDelivery attempts may only grow, by one, when an attempt starts' USING ERRCODE = '23514';
  END IF;
  IF began AND NOT (OLD."status" = 'PROCESSING' AND NEW."status" = 'PROCESSING') THEN
    RAISE EXCEPTION 'AlertDelivery attempt can only start inside a PROCESSING claim' USING ERRCODE = '23514';
  END IF;

  -- infraFailures: +1 só quando um claim NÃO iniciado termina (volta a PENDING ou esgota em FAILED); nunca em outro caso.
  infra_step := CASE
    WHEN OLD."status" = 'PROCESSING' AND NEW."status" IN ('PENDING','FAILED') AND OLD."attemptStartedAt" IS NULL AND NEW."infraFailures" > OLD."infraFailures" THEN 1
    ELSE 0 END;
  IF (NEW."infraFailures" - OLD."infraFailures") <> infra_step THEN
    RAISE EXCEPTION 'AlertDelivery infraFailures may only grow, by one, when an unstarted claim ends' USING ERRCODE = '23514';
  END IF;

  IF NEW."status" = 'PROCESSING' AND OLD."status" = 'PENDING' AND NEW."attemptStartedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'AlertDelivery claim must start without a started attempt' USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'SENT' AND OLD."attemptStartedAt" IS NULL THEN
    RAISE EXCEPTION 'AlertDelivery cannot be SENT without a started attempt' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
