-- 01C.12B-1 — Fundação da entrega durável de notificações (ADITIVA).
-- Nenhuma linha existente é alterada e NENHUMA entrega é criada para alertas históricos (eles ficam "legados" e nunca são
-- reenviados). Só adiciona: uma tabela, dois índices únicos (alvos das FKs compostas) e objetos auxiliares.
--
-- ROLLBACK (manual, perde apenas metadados de entrega; `Alert.sent/sentAt` continua válido porque é o espelho):
--   DROP TABLE "AlertDelivery";
--   DROP FUNCTION "alert_delivery_guard"();
--   DROP INDEX "Alert_id_endpointId_channel_key";
--   DROP INDEX "Endpoint_id_userId_key";

-- CreateTable
CREATE TABLE "AlertDelivery" (
    "id" TEXT NOT NULL,
    "alertId" TEXT NOT NULL,
    "endpointId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "channelRef" TEXT,
    "seq" BIGSERIAL NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 6,
    "infraFailures" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAttemptAt" TIMESTAMP(3),
    "attemptStartedAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "lastHttpStatus" INTEGER,
    "claimToken" TEXT,
    "claimedBy" TEXT,
    "claimExpiresAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AlertDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AlertDelivery_seq_key" ON "AlertDelivery"("seq");

-- CreateIndex
CREATE INDEX "AlertDelivery_endpointId_channel_seq_idx" ON "AlertDelivery"("endpointId", "channel", "seq");

-- CreateIndex
CREATE INDEX "AlertDelivery_userId_status_idx" ON "AlertDelivery"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AlertDelivery_alertId_channel_key" ON "AlertDelivery"("alertId", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "Endpoint_id_userId_key" ON "Endpoint"("id", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Alert_id_endpointId_channel_key" ON "Alert"("id", "endpointId", "channel");

-- AddForeignKey
ALTER TABLE "AlertDelivery" ADD CONSTRAINT "AlertDelivery_alertId_endpointId_channel_fkey" FOREIGN KEY ("alertId", "endpointId", "channel") REFERENCES "Alert"("id", "endpointId", "channel") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertDelivery" ADD CONSTRAINT "AlertDelivery_endpointId_userId_fkey" FOREIGN KEY ("endpointId", "userId") REFERENCES "Endpoint"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------------
-- Objetos que o Prisma não modela (não aparecem no schema.prisma e não geram divergência no `migrate diff`).
-- ---------------------------------------------------------------------------------------------------------------------

-- Índices parciais do despachante: entregas devidas (PENDING por horário) e claims a expirar (PROCESSING por prazo).
CREATE INDEX "AlertDelivery_due_idx" ON "AlertDelivery"("nextAttemptAt", "seq") WHERE "status" = 'PENDING';
CREATE INDEX "AlertDelivery_claim_expiry_idx" ON "AlertDelivery"("claimExpiresAt") WHERE "status" = 'PROCESSING';

-- Estados, contadores e claims consistentes: o banco recusa linhas inválidas, qualquer que seja o código que escreva.
ALTER TABLE "AlertDelivery"
  ADD CONSTRAINT "AlertDelivery_status_chk" CHECK ("status" IN ('PENDING','PROCESSING','SENT','FAILED','SKIPPED','CANCELLED')),
  ADD CONSTRAINT "AlertDelivery_channel_chk" CHECK ("channel" IN ('EMAIL','DISCORD','TELEGRAM')),
  ADD CONSTRAINT "AlertDelivery_counters_chk" CHECK ("maxAttempts" BETWEEN 1 AND 20 AND "attempts" >= 0 AND "attempts" <= "maxAttempts" AND "infraFailures" >= 0),
  ADD CONSTRAINT "AlertDelivery_error_chk" CHECK (("lastErrorCode" IS NULL OR "lastErrorCode" ~ '^[A-Z0-9_]{1,64}$') AND ("lastHttpStatus" IS NULL OR "lastHttpStatus" BETWEEN 100 AND 599)),
  -- Claim completo se e somente se PROCESSING.
  ADD CONSTRAINT "AlertDelivery_claim_chk" CHECK (
    ("status" = 'PROCESSING' AND "claimToken" IS NOT NULL AND "claimedBy" IS NOT NULL AND "claimExpiresAt" IS NOT NULL)
    OR ("status" <> 'PROCESSING' AND "claimToken" IS NULL AND "claimedBy" IS NULL AND "claimExpiresAt" IS NULL)),
  -- Tentativa iniciada só existe dentro de um claim e implica pelo menos uma tentativa efetiva contada.
  ADD CONSTRAINT "AlertDelivery_started_chk" CHECK ("attemptStartedAt" IS NULL OR ("status" = 'PROCESSING' AND "lastAttemptAt" IS NOT NULL AND "attempts" >= 1)),
  -- SENT <=> sentAt, e SENT exige ao menos uma tentativa efetiva; estados finais sem sucesso exigem um código de motivo.
  ADD CONSTRAINT "AlertDelivery_sent_chk" CHECK (("status" = 'SENT') = ("sentAt" IS NOT NULL) AND ("status" <> 'SENT' OR "attempts" >= 1)),
  ADD CONSTRAINT "AlertDelivery_reason_chk" CHECK ("status" NOT IN ('FAILED','SKIPPED','CANCELLED') OR "lastErrorCode" IS NOT NULL),
  -- Identidade futura do canal ainda não é usada.
  ADD CONSTRAINT "AlertDelivery_channelref_chk" CHECK ("channelRef" IS NULL);

-- Transições válidas e identidade imutável (defesa em profundidade; os primitivos já usam CAS).
CREATE FUNCTION "alert_delivery_guard"() RETURNS trigger AS $$
BEGIN
  IF NEW."alertId" <> OLD."alertId" OR NEW."endpointId" <> OLD."endpointId" OR NEW."userId" <> OLD."userId"
     OR NEW."channel" <> OLD."channel" OR NEW."seq" <> OLD."seq" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'AlertDelivery identity is immutable' USING ERRCODE = '23514';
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

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AlertDelivery_guard_trg" BEFORE UPDATE ON "AlertDelivery" FOR EACH ROW EXECUTE FUNCTION "alert_delivery_guard"();
