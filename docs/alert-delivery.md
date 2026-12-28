# Entrega durável de alertas — fundação (Security 01C.12B-1)

Escopo desta etapa: **somente a fundação persistente** (tabela `AlertDelivery`, migration e primitivas de
persistência). O envio de produção continua **inline** (`healthCheckRunner` → `alertNotifier`). Nenhum
dispatcher, worker ou fila `alert-deliveries` está ativo. Nada é criado em `AlertDelivery` em produção.

## 1. Modelo

`AlertDelivery` = uma intenção de entrega de um `Alert` em um canal. PostgreSQL é a fonte da verdade;
`Alert.sent/sentAt` permanecem como espelho de compatibilidade, atualizado na **mesma transação** que
marca a entrega como `SENT`. Alertas históricos (sem linha em `AlertDelivery`) são *legados*: nunca são
reenviados nem reivindicados.

### Estados

`PENDING → PROCESSING → SENT | FAILED | PENDING (retry)`; `PENDING → CANCELLED`; `PROCESSING → CANCELLED`
(somente se a tentativa ainda não começou); `SKIPPED` nasce terminal (canal não configurado).
Terminais (`SENT`, `FAILED`, `SKIPPED`, `CANCELLED`) são imutáveis (trigger `alert_delivery_guard`).

### Contadores (ARC-02)

| Campo | Significado |
| --- | --- |
| `attempts` | tentativas **efetivas**: incrementa apenas em `beginAttempt` (direito exclusivo de iniciar). Máx. 6. |
| `infraFailures` | reservas devolvidas sem iniciar (fila indisponível etc.). Não consome `attempts`; limitado a 10 (`INFRA_EXHAUSTED` → `FAILED`). |
| `attemptStartedAt` | marca o início efetivo; a partir daí o resultado externo pode ser desconhecido. |

Claim expirado **sem** início = falha de infraestrutura. Claim expirado **com** início = `OUTCOME_UNKNOWN`
(a tentativa já foi contada; pode haver duplicata — semântica *at-least-once*, nunca *exactly-once*).

## 2. Primitivas (`backend/src/services/alertDeliveryStore.ts`)

`createDelivery`, `createAlertWithDeliveries` (alerta + entregas na mesma transação), `claimDue`
(`FOR UPDATE SKIP LOCKED`, só monitores ativos), `ownsClaim`, `beginAttempt`, `completeSent` (CAS + espelho
`Alert.sent` atômico), `completeRetry`, `completeFailed`, `releaseUnstarted`, `recoverExpired`,
`cancelUnstartedForEndpoint`, `deliveryJobId`. Transações curtas; nenhuma chamada externa dentro delas.

## 3. Resoluções ARC

- **ARC-01 — id do job BullMQ:** `delivery-<deliveryId>-<attempt>` (hífens). O BullMQ 5.78 rejeita ids com
  mais de dois `:` e só tolera a forma de 3 partes como compatibilidade legada *deprecated*; o número da
  tentativa evita colisão com jobs concluídos (um `add` com id repetido é silenciosamente ignorado). A fila
  **não** foi implementada; apenas o formato do id foi verificado em Redis descartável.
- **ARC-02:** ver contadores acima — falhas de infraestrutura não queimam tentativas, e há teto para elas.
- **ARC-03 — direito exclusivo de iniciar:** `beginAttempt` é um `UPDATE` condicional
  (`attemptStartedAt IS NULL`, mesmo `claimToken`, `PROCESSING`, lease válido, `attempts < maxAttempts`).
  Dois consumidores com o **mesmo** token serializam no lock da linha; o segundo reavalia e obtém 0 linhas.
  Duplicidade residual: se o processo cair depois de iniciar e antes de confirmar, a entrega externa pode
  ter ocorrido; a recuperação marca `OUTCOME_UNKNOWN` e reentra na fila (pode duplicar).
- **ARC-04 — limites agregados por usuário/canal (NÃO implementado):** `SKIP LOCKED` sozinho não garante
  cotas agregadas. Plano: serializar a fase curta de claim por (usuário, canal) com
  `pg_try_advisory_xact_lock` e contar `PROCESSING` do par dentro da mesma transação antes de reservar.
- **ARC-05:** produção segue inline e inalterada; a criação de entregas só é exercitada em testes
  isolados. Ativação futura (12B-3): o runner passa a criar alerta+entregas na mesma transação e deixa de
  enviar inline, **na mesma mudança**, evitando envio duplo. A rota DELETE passará a chamar
  `cancelUnstartedForEndpoint`.
- **ARC-06 — integridade referencial no banco:** FKs compostas
  `("alertId","endpointId","channel") → Alert("id","endpointId","channel")` e
  `("endpointId","userId") → Endpoint("id","userId")` (ambas `ON DELETE CASCADE`), `UNIQUE(alertId, channel)`
  (idempotência), CHECKs de estado/contadores/claim/erro e trigger de transições.

## 4. Semântica de CANCELLED

Cancela apenas entregas **não iniciadas** (`PENDING` e `PROCESSING` sem `attemptStartedAt`). Entregas já
iniciadas continuam e podem terminar normalmente; `SENT` permanece `SENT`. `CANCELLED` **não** garante que
nada foi entregue externamente.

## 5. Migration e rollback

`backend/prisma/migrations/20261228000000_add_alert_delivery/migration.sql` é aditiva (nova tabela, dois
índices únicos novos em `Alert` e `Endpoint`, função/trigger). Dados existentes não são alterados.
Rollback manual: `DROP TABLE "AlertDelivery"; DROP FUNCTION "alert_delivery_guard"();
DROP INDEX "Alert_id_endpointId_channel_key"; DROP INDEX "Endpoint_id_userId_key";`.
Em tabelas grandes, a criação dos índices únicos faz varredura completa — planejar janela.
`prisma migrate diff` (banco migrado × `schema.prisma`) não reporta drift (índices parciais, CHECKs e
trigger não são modelados pelo Prisma, mas o diff os ignora corretamente).
`seq` (BIGINT) é exposto como string; nunca serialize `BigInt` em JSON.

## 6. Riscos residuais

Duplicata após queda/expiração de lease; `OUTCOME_UNKNOWN`; builds de índice único em tabelas grandes;
objetos SQL fora do modelo Prisma devem ser preservados em futuras migrations.

## 7. Suíte de testes

`npm test` usa `--test-concurrency=2` (era 3 na 12B-1; na 12B-1.1 a concorrência 3 ainda falhou 1 de 2 execuções): com a nova suíte de integração (containers + CLI do Prisma) a
execução totalmente paralela deixava o teste de navegador `auth-races` (sensível a timing) instável (falhou
3/3 execuções; sem a nova suíte, 830/830). Com concorrência 2: 856/856 em 3 execuções consecutivas.

## 8. Auditoria 01C.12B-1.1

- Claims/fencing verificados em PostgreSQL descartável (testes 21–26): claim expirado antes/depois de
  `beginAttempt`, finalização tardia de worker antigo (todos os finalizadores recusam o token antigo),
  recuperação concorrente (`SKIP LOCKED` pula a linha segurada por uma confirmação em andamento), novo claim
  após crash (`attempts` honesto) e exclusão em cascata com tentativa em voo (finalizadores retornam recusa).
  `OUTCOME_UNKNOWN` nunca vira `SENT`, nunca define `sentAt` nem `Alert.sent`.
- Mutação: remover o predicado de token de `completeSent` derruba os testes 11 e 25.
- Lacuna de defesa em profundidade (não corrigida; exige nova migration, sujeita a aprovação): o trigger não
  protege `claimToken`, `claimedBy`, `claimExpiresAt`, `attemptStartedAt` e `maxAttempts` em atualizações
  `PROCESSING → PROCESSING`. As primitivas nunca fazem isso; só SQL manual/código futuro incorreto faria.
- Migrations automáticas em dev: o backend do compose roda `prisma migrate deploy` a cada (re)início e todos
  os serviços têm `restart: always` (voltam sozinhos quando o Docker Desktop sobe). Estratégia proposta na
  resposta da auditoria; nada foi alterado em Docker/compose/scripts.
