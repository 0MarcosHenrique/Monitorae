-- 01C.12B-3.1 — Permite PROCESSING -> SKIPPED somente para NOT_CONFIGURED descoberto ANTES de iniciar a tentativa (ADITIVA).
-- Só substitui o corpo da função "alert_delivery_guard"; não altera tabelas, colunas, índices, constraints nem dados.
-- As migrations 20261228000000_add_alert_delivery e 20261229000000_harden_alert_delivery_guard NÃO são editadas.
--
-- Todos os invariantes da migration anterior permanecem. Acrescenta-se APENAS:
--   * PROCESSING -> SKIPPED é aceito quando: o claim existe e a tentativa NÃO foi iniciada (OLD e NEW sem attemptStartedAt),
--     lastErrorCode = 'NOT_CONFIGURED'; attempts e infraFailures não mudam (regras existentes) e o claim é limpo (CHECK claim_chk).
--   * Continuam proibidos: PENDING -> SKIPPED, SKIPPED a partir de tentativa iniciada, qualquer outro motivo, e alterar SKIPPED.
-- O trigger protege INVARIANTES DE DADOS; ele não autentica o autor. A propriedade do claim (token, lease vigente) continua
-- sendo verificada pela primitiva CAS (completeSkipped).
--
-- ROLLBACK (manual): recriar a função como em 20261229000000_harden_alert_delivery_guard (sem o ramo SKIPPED). Entregas já
-- SKIPPED/NOT_CONFIGURED permanecem válidas (estado terminal; o CHECK exige motivo).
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
    OR (OLD."status" = 'PROCESSING' AND NEW."status" IN ('PENDING','SENT','FAILED','CANCELLED','SKIPPED'))) THEN
    RAISE EXCEPTION 'Invalid AlertDelivery transition % -> %', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;

  -- PROCESSING -> SKIPPED existe para UM caso: o worker descobriu, ANTES de iniciar qualquer tentativa, que o canal não está
  -- configurado. Exige claim sem tentativa iniciada e o motivo NOT_CONFIGURED; contadores não mudam (as regras de attempts e
  -- infraFailures abaixo já recusam qualquer variação). PENDING -> SKIPPED continua proibido (só a criação nasce SKIPPED).
  IF NEW."status" = 'SKIPPED' AND OLD."status" = 'PROCESSING' THEN
    IF OLD."attemptStartedAt" IS NOT NULL OR NEW."attemptStartedAt" IS NOT NULL OR NEW."lastErrorCode" IS DISTINCT FROM 'NOT_CONFIGURED' THEN
      RAISE EXCEPTION 'AlertDelivery can only be SKIPPED from an unstarted claim with reason NOT_CONFIGURED' USING ERRCODE = '23514';
    END IF;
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
