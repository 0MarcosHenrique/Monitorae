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
- Migrations automáticas em dev: tratadas na 01C.12B-1.2 (ver `docs/migrations.md`): a inicialização só verifica o estado;
  a aplicação é manual, confirmada e restrita a destinos de desenvolvimento.

## 9. Endurecimento do trigger (01C.12B-1.2, parte B)

Migration `20261229000000_harden_alert_delivery_guard` (aditiva: só `CREATE OR REPLACE FUNCTION "alert_delivery_guard"()`;
tabelas, índices, constraints, trigger e dados não mudam; a migration `20261228000000` não foi editada).

Invariantes protegidos (OLD → NEW):

- `maxAttempts` imutável em todo o ciclo de vida (o orçamento aprovado não pode ser ampliado);
- `PROCESSING → PROCESSING`: `claimToken`, `claimedBy` e `claimExpiresAt` não mudam (não existe renovação de lease);
  um `attemptStartedAt` existente não pode ser apagado nem refeito;
- `attempts` cresce somente em +1 e somente quando a tentativa começa (`attemptStartedAt` NULL → valor, dentro de PROCESSING);
- `infraFailures` cresce somente em +1 e somente quando um claim **não iniciado** termina (`PROCESSING → PENDING | FAILED`);
- `SENT` exige tentativa iniciada (lacuna nova encontrada na reprodução: uma 2ª rodada de claim, com `attempts ≥ 1`, podia ir a
  `SENT` sem `beginAttempt`); `PENDING → PROCESSING` nasce sem tentativa iniciada.

**Limite:** o trigger protege invariantes de dados; ele **não autentica** o autor da escrita. Manter o mesmo `claimToken` num
`UPDATE` não prova que o autor é o dono do claim. A propriedade continua sendo verificada pelas primitivas (CAS por token).

Evidência: `tests/alertDeliveryGuard.integration.test.ts` (B1 reproduz as 13 lacunas na versão anterior, aplica a migration pelo
CLI, confirma dados idênticos e catálogos idênticos, e que todas passam a ser recusadas; B2 compara banco novo × incremental nos
catálogos do PostgreSQL e `migrate diff`; B3 remove cada invariante do SQL e prova que a lacuna volta a passar) e o teste 27 de
`alertDeliveryFoundation.integration.test.ts` (todas as transições legítimas continuam válidas).

### Aplicar ao banco de desenvolvimento (procedimento futuro, não executado)

1. Revisar e aprovar o commit; confirmar que `20261229000000_harden_alert_delivery_guard` está em `backend/prisma/approved-migrations.txt`.
2. Recriar o backend com o compose novo: `docker compose up -d backend` (passa a rodar `db:check`, que recusará iniciar com a migration pendente — esperado).
3. `docker compose --profile migrate run --rm -e MIGRATE_CONFIRM=apply:postgres:5432/<banco> migrate`.
4. `docker compose up -d backend` de novo; o `db:check` deve liberar a inicialização.

## 10. Notificador estruturado (01C.12B-2)

`attemptDelivery(channel, message, { signal?, delivery? })` em `alertNotifier.ts` devolve um `DeliveryOutcome` e nunca lança.
`deliverAlert` virou um adaptador booleano (`true` só para `ACCEPTED`) e o fluxo inline (runner) continua exatamente o mesmo:
sem `delivery` o conteúdo enviado é idêntico ao anterior. Nada cria `AlertDelivery`; não há dispatcher, fila nem worker.

| Resultado | Quando | Efeito futuro (12B-3) |
| --- | --- | --- |
| `ACCEPTED` | HTTP 2xx / SMTP 2xx | `completeSent` |
| `TRANSIENT` | HTTP 408/425/429/5xx; SMTP 4xx; DNS/conexão/TLS que falharam **antes** de enviar; erro de rede SMTP antes do DATA | `completeRetry` |
| `PERMANENT` | HTTP 400/401/403/404/410 e demais 4xx/3xx; SMTP 5xx, EAUTH, EENVELOPE; política SSRF/redirect/destino; webhook ou token fora do formato | `completeFailed` |
| `NOT_CONFIGURED` | canal sem configuração (nada é tentado, nada é logado) | `SKIPPED` |
| `UNKNOWN` | timeout/abort/resposta ilegível **depois** de a requisição sair; SMTP: queda depois do DATA ou prazo geral | tentativa já contada; pode duplicar (`OUTCOME_UNKNOWN`) |

Códigos: `[A-Z0-9_]{1,64}` (mesmo formato de `AlertDelivery.lastErrorCode`) e `httpStatus` 100–599. O resultado nunca guarda mensagem
de erro, URL, token, credencial SMTP nem corpo de resposta.

Evidência SMTP: o nodemailer reporta toda queda como `ECONNECTION`/`CONN`, sem a fase. O notificador observa (sem registrar nada)
se o `DATA` ou o corpo começou a ser transmitido e anexa essa evidência ao erro; sem evidência, assume-se que **pode** ter sido
entregue (`UNKNOWN`). O prazo geral (`withDeadline`) é sempre `UNKNOWN`: o nodemailer continua em segundo plano e pode concluir.

Identificadores e conteúdo (preparação, **não** garantem exactly-once):

- `deliveryRef(id)`: referência curta e estável (`7F3A-9C21`) derivada do id da entrega, no rodapé de Discord/Telegram/e-mail;
- `smtpMessageId(id, from)`: `<monitorae-delivery.<id>@<domínio do remetente>>`, o mesmo em todas as tentativas; ids ou remetentes
  com caracteres de controle nunca chegam ao cabeçalho;
- rodapé: `Evento: <UTC> UTC`, `Ref: …` e, se o envio ocorre **mais de 2 minutos** depois do evento, `[ATRASO] …`; sem URLs.
  O limite do canal é aplicado à mensagem, nunca ao rodapé.

## 11. Runtime durável (01C.12B-3)

**Ativação.** `ALERT_DELIVERY_MODE=inline` (padrão) mantém o envio inline do runner. `durable` é opt-in e **não está ativado
no ambiente de desenvolvimento**. O runner lê só essa variável (`readAlertDeliveryMode`), então outra configuração inválida
nunca derruba health checks.

**Fluxo durável.** Na MESMA transação: status do monitor, incidente, `Alert` e `AlertDelivery` (canais sem configuração já nascem
`SKIPPED`). Após o commit, `signalDeliveries()` (best-effort, nunca lança) acorda o dispatcher. O runner não chama provedor.
Se a criação da entrega falha, tudo sofre rollback (sem intenção órfã).

**Peças** (fábricas com injeção; sem efeito colateral no import):
- `alertDispatcher`: ciclo de 20 s (+ sinal imediato): recupera claims vencidos → `ping` da fila → `claimDueWithinCapacity` →
  enfileira só após o commit. Redis fora: nenhuma reserva, backoff exponencial (1 s → 30 s). Falha de enqueue: `releaseUnstarted`
  (`infraFailures`+1, `attempts` intacto) e backoff. Ciclos sobrepostos são coalescidos.
- Limite global: `pg_advisory_xact_lock` + contagem de `PROCESSING` numa transação curta antes de reivindicar (vale entre instâncias;
  `ALERT_MAX_IN_FLIGHT`). Sem cotas por usuário/canal (12B-4).
- Fila BullMQ `alert-deliveries`: `attempts:1`, retenção limitada, payload só `{deliveryId, claimToken}`. **ARC-10:** job id
  `delivery-<deliveryId>-<claimToken>`: mesma reserva deduplica; nova reserva (mesmo `attempts`) gera job novo mesmo com job antigo
  retido; job antigo executado depois de novo claim vira `STALE_CLAIM` pelo fencing. Perda total do Redis: leases vencem e o
  dispatcher reivindica de novo.
- `alertDeliveryWorker`: valida payload estrito, carrega (relógio do PG), confere status/token/lease/monitor ativo, `beginAttempt`
  (recusa monitor inativo) e só então chama o notificador; finaliza por CAS. Mapeamento: ACCEPTED→SENT; PERMANENT→FAILED;
  TRANSIENT→PENDING (retry fixo `ALERT_RETRY_DELAY_MS`); UNKNOWN→PENDING `OUTCOME_UNKNOWN`.
- `alertDeliveryRuntime`: `start()` atômico/idempotente (falha parcial desfaz tudo); `stop()` idempotente: dispatcher → worker
  (espera `ALERT_SHUTDOWN_GRACE_MS`, depois aborta o sinal e fecha à força) → fila. Prisma/publisher são do servidor.

**Exclusão de monitor.** `DELETE` desativa e cancela, na mesma transação, as entregas não iniciadas (`CANCELLED`). Já iniciadas
continuam; exclusão física durante o envio faz a finalização ser recusada sem exceção.

**ARC-07 (SMTP).** O socket é criado por nós (exceto porta 465) e destruído no deadline/abort: sem conexões ou timers acumulados.
O deadline continua `UNKNOWN`. Cancelar localmente não garante que a mensagem não tenha sido recebida.
**ARC-08/09.** Telegram só é `ACCEPTED` com `{"ok":true}`; `ok:false` → PERMANENT; resposta inválida → UNKNOWN. `Retry-After`
(header ou corpo) é capturado sanitizado e limitado a 3600 s em `retryAfterSec`; o worker ainda não o usa (12B-4).

**Transição e rollback.** inline → durable: alertas históricos sem `AlertDelivery` nunca são reenviados; entregas já criadas
continuam pendentes se voltar a `inline` (e voltam a ser processadas ao reativar `durable`). Rollback = `ALERT_DELIVERY_MODE=inline`.

**Limites residuais.** (1) Entrega at-least-once: crash após aceite do provedor e antes da confirmação gera duplicata possível
(mesma `Ref`/Message-ID). (2) SMTP na porta 465 (TLS implícito) não é cancelável pelo socket: limitado pelos timeouts de
conexão/greeting/socket. (3) *(resolvido na 12B-3.1, ver seção 12.)* (4) Retry fixo, sem jitter/cotas/ordem
(12B-4).

## 12. NOT_CONFIGURED → SKIPPED (01C.12B-3.1)

**Causa.** O worker só descobria "canal não configurado" dentro de `attemptDelivery`, isto é, DEPOIS de `beginAttempt`. A
tentativa já estava contada e o trigger (`alert_delivery_guard`) proibia `PROCESSING → SKIPPED`, então a entrega terminava
`FAILED`/`NOT_CONFIGURED` e gastava uma tentativa efetiva sem enviar nada.

**Correção.** (1) O worker consulta a configuração efetiva (`isChannelConfigured`, as mesmas condições do notificador) ANTES de
`beginAttempt`; se faltar configuração, `completeSkipped` finaliza `SKIPPED`/`NOT_CONFIGURED` sob o claim vigente. CAS: token,
`PROCESSING`, lease vigente, sem tentativa iniciada e monitor ativo. `attempts` e `infraFailures` não mudam, nenhuma chamada
externa é feita e `Alert.sent` continua `false`. (2) Migration aditiva `20261230000000_allow_skipped_not_configured` (só
substitui o corpo da função): aceita `PROCESSING → SKIPPED` somente com `attemptStartedAt` nulo (antes e depois) e
`lastErrorCode='NOT_CONFIGURED'`; todos os demais invariantes permanecem (`PENDING → SKIPPED` segue proibido, terminais são
imutáveis, contadores inalterados, claim limpo pelo CHECK). O trigger protege invariantes de dados; a autoria do claim é do CAS.

**Corrida de configuração.** Se a configuração sumir entre a checagem e o envio, `attemptDelivery` devolve `NOT_CONFIGURED` com a
tentativa JÁ iniciada: ela não pode virar SKIPPED e termina `FAILED`/`NOT_CONFIGURED` (a tentativa está contada). Falhas
permanentes reais (HTTP 4xx, configuração inválida) continuam `FAILED`.

**Códigos.** Entregas criadas já SKIPPED pelo runner usam `CHANNEL_NOT_CONFIGURED`; as finalizadas pelo worker usam
`NOT_CONFIGURED`. **Rollback.** Recriar a função como na migration 20261229000000 (sem o ramo SKIPPED); linhas já SKIPPED seguem válidas.

## 13. Retry, cotas, backpressure e ordenação (01C.12B-4)

**Retry.** No máximo 6 tentativas EFETIVAS (`maxAttempts`). Depois de cada falha transitória ou desconhecida a espera nominal é
30 s, 2 min, 8 min, 30 min e 2 h; a sexta falha esgota a entrega (`FAILED`, com o último código sanitizado, p.ex. `HTTP_503`;
nunca há retry infinito). Jitter simétrico de ±15% (`ALERT_RETRY_JITTER`, mínimo 85% do nominal); `ALERT_RETRY_DELAYS_MS`
substitui a curva. Relógio e RNG são injetáveis (`createRetryPolicy`). `PERMANENT` nunca é reenviado. `UNKNOWN` é reenviado com a
marca `OUTCOME_UNKNOWN`: a mensagem pode ter saído, então **uma duplicação externa é possível** (mesma `Ref`/Message-ID). A
recuperação de um claim iniciado e vencido usa a mesma curva (um jitter por ciclo de recuperação).

**Retry-After.** O notificador captura só um número (segundos inteiros, HTTP-date em GMT ou `retry_after` do corpo), entre 0 e 24 h;
a política o aplica como PISO da espera (só alonga o backoff) com teto de 1 h. Não consome nem devolve tentativas e nenhum header
é persistido (o valor vira `nextAttemptAt`). Negativo, texto, outros formatos de data e exageros são ignorados.

**Cotas** (claim serializado por `pg_advisory_xact_lock`, contagem + escolha + UPDATE na mesma transação curta, válido entre
processos): 4 em PROCESSING globalmente (`ALERT_MAX_IN_FLIGHT`), 2 por usuário (`ALERT_MAX_PER_USER`), por canal
`ALERT_MAX_PER_CHANNEL_{EMAIL,DISCORD,TELEGRAM}` (2/3/3). Candidatas intercaladas entre usuários (justiça). O `concurrency` do BullMQ
(`ALERT_WORKER_CONCURRENCY`) é local ao processo e NÃO substitui as cotas.

**Backpressure.** A criação da entrega nunca é bloqueada nem descartada (o runner e o health check ficam como estão). O usuário que
atinge 1.000 PENDING (`ALERT_PENDING_CEILING_PER_USER`) é marcado como saturado: nada vira SKIPPED/CANCELLED por backlog, o
dispatcher registra a saturação (no máximo 1 aviso/min, sem dados do usuário) e passa a dar a ele no máximo 1 slot em PROCESSING,
para que um monitor em flapping não monopolize a capacidade. **Limitação:** isto protege os demais usuários, mas não reduz a
ingestão (reduzi-la exigiria pausar health checks ou descartar eventos, o que não foi feito). Alternativa segura para a 12B-5, com
aprovação: coalescer entregas PENDING de um mesmo monitor/canal supersedidas por um estado mais novo (preservando o histórico de
alertas) e/ou alertar o dono do monitor.

**Ordenação DOWN/UP** (mesmo monitor e canal). Uma entrega só é candidata se não houver entrega anterior (`seq` menor) em
PENDING/PROCESSING; depois de 10 min desde a criação (`ALERT_ORDER_OVERRUN_MS`) ela pode ultrapassar. O DOWN nunca é descartado
por idade: segue pendente e, ao ser enviado, leva `[ATRASO]` (>2 min). Uma mensagem enviada enquanto existe anterior não confirmada
leva `[ANTERIOR PENDENTE]` (sem dados do monitor). `seq` (BIGSERIAL) sozinho NÃO é ordem de commit entre transações concorrentes
(provado em teste); para o MESMO monitor ela coincide porque o runner executa `SELECT ... FOR UPDATE` no monitor antes de criar
alerta e entrega, e a transação seguinte só insere depois do commit da anterior. Nenhuma migration foi necessária. Latência:
o UP liberado só é reivindicado no próximo ciclo do dispatcher (<= `ALERT_DISPATCH_INTERVAL_MS`).

**Migrations.** `start()` do runtime durável verifica em `_prisma_migrations` (somente leitura) as migrations exigidas
(`REQUIRED_DURABLE_MIGRATIONS`). Pendente, ou banco/tabela inacessível: falha fechada, sem fila/worker/dispatcher, sem aplicar nada;
o servidor encerra (o modo `inline`, padrão, não faz esta verificação).

**Ativação e rollback.** Inalterados (seção 11): `ALERT_DELIVERY_MODE=durable` é opt-in, e `inline` continua sendo o padrão.

## 14. API e interface de entrega (01C.12B-5)

**Contrato.** `GET /api/endpoints/:id` devolve `alerts` (20 mais recentes, `createdAt desc`) em forma pública explícita (`backend/src/services/alertDeliveryView.ts`):
`{ id, endpointId, type, channel, message, sent, sentAt, createdAt, legacy, delivery }`. `delivery` é `null` para registros legados (sem `AlertDelivery`) ou
`{ deliveryId, status, channel, attempts, maxAttempts, nextAttemptAt, sentAt, lastErrorCode, lastHttpStatus, createdAt }`. A seleção é por whitelist (`DELIVERY_PUBLIC_SELECT`), na mesma query (sem N+1).
`nextAttemptAt` só aparece em PENDING, `sentAt` só em SENT, `lastErrorCode` só se casar `^[A-Z0-9_]{1,64}$`, `lastHttpStatus` só inteiro 100–599.
Nunca expostos: `claimToken`, `claimedBy`, `claimExpiresAt`, `attemptStartedAt`, `seq`, `userId`, `channelRef`, `infraFailures`, URLs/tokens/SMTP, erros internos. `sent`/`sentAt` seguem compatíveis.

**Estados na UI.** PENDING sem tentativa = Pending; PENDING com tentativa = Retry scheduled; PROCESSING = Processing (não afirma requisição em voo); SENT = Delivered (aceito pelo provedor, não é recibo de leitura);
FAILED = Failed; SKIPPED = Not configured (códigos NOT_CONFIGURED/CHANNEL_NOT_CONFIGURED) ou Not sent; CANCELLED = Cancelled; OUTCOME_UNKNOWN não é confirmação. Códigos passam por tabela controlada (`frontend/src/lib/alertDelivery.ts`) com fallback seguro.

**Legado.** Sem `AlertDelivery`: `sent=true` → "Delivered (legacy)"; `sent=false` → "Not confirmed (legacy)", sem sugerir retry durável.

**Refresh.** Reaproveita o carregamento existente; polling de 15 s apenas enquanto houver PENDING/PROCESSING, uma requisição por vez, pausado com aba oculta, limpo no unmount; respostas obsoletas descartadas por `latestRequest`.

**Testes.** `alertDeliveryApi.integration.test.ts` (contrato, isolamento, 401/428/409/404), `frontendAlertDelivery.test.ts` (apresentação e renderização via runner do backend, pois o frontend não tem framework de teste).
Manual, fora do `npm test`: `npx tsx tests/e2e/browserAlertDelivery.e2e.ts` (variáveis `FRONTEND_DIR`, `SCREEN_DIR`, `BROWSER`; Edge headless via CDP, infra descartável, provedores simulados).

**Limites.** Sem ações manuais (reenviar/cancelar); sem coalescing; observabilidade de saturação fica para 12B-6; o dashboard não exibe alertas.
