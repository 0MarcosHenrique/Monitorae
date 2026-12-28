# Migrations em desenvolvimento — segurança operacional (01C.12B-1.2)

## Princípio

**Iniciar o backend nunca aplica migrations.** Aplicar é um passo manual, explícito e confirmado.
Motivo: antes, o comando do backend rodava `prisma migrate deploy` a cada (re)início e todos os serviços tinham
`restart: always`; subir o Docker Desktop reaplicava qualquer migration presente no código (montado por bind mount)
no banco de desenvolvimento, sem ninguém pedir.

## Arquitetura

| Peça | Papel |
| --- | --- |
| `backend/scripts/migration-guard.js check` | Executado na inicialização (`npm run db:check`). **Somente leitura.** Compara `prisma/migrations` com `_prisma_migrations`. Não lê `MIGRATE_CONFIRM` e não tem caminho que execute `migrate deploy`. |
| `backend/scripts/migration-guard.js apply` | Aplicação manual (serviço `migrate`). Valida destino, exige confirmação, só aplica migrations aprovadas. |
| `backend/prisma/approved-migrations.txt` | Lista de migrations que o fluxo manual pode aplicar. Entra aqui só o que foi revisado e aprovado (commit). |
| `docker-compose.yml` → `backend` | `prisma:generate && db:check && dev`; `restart: on-failure:3`. |
| `docker-compose.yml` → `migrate` | `profiles: ["migrate"]`, `restart: "no"`, sem portas. Não sobe com `docker compose up`. |
| `npm run prisma:deploy` | Desativado de propósito (falha fechado). Um container antigo que ainda use o comando velho não aplica nada. |

### O que a verificação (`check`) recusa (código de saída ≠ 0)

migrations **pendentes**, **com falha** (linha sem `finished_at`), **aplicadas mas ausentes no código**,
**editadas depois de aplicadas** (checksum diferente; finais de linha CRLF/LF não contam como edição) e **fora de ordem**;
e também banco inacessível, credenciais recusadas ou banco inexistente (código 4). Mensagens não contêm
credenciais nem a URL completa.

Códigos: `0` ok · `2` destino/configuração recusados · `3` estado incompatível · `4` não foi possível verificar.

## Comando manual

```
docker compose --profile migrate run --rm -e MIGRATE_CONFIRM=apply:postgres:5432/<nome-do-banco> migrate
```

A mensagem de recusa do `check` e do `apply` mostra o destino (`host:porta/banco`, sem credenciais) e o token exato.

### Validação do destino (todas obrigatórias)

1. `MIGRATE_ENV=development` (fixado no serviço) e `NODE_ENV` diferente de `production`.
2. Host em `postgres`, `localhost`, `127.0.0.1`, `[::1]`; nunca remoto.
3. Porta numérica válida; nome do banco `[A-Za-z0-9_]+`; parâmetros de conexão só `schema` e `connect_timeout`
   (`host=` poderia redirecionar a conexão).
4. `MIGRATE_CONFIRM` igual a `apply:<host>:<porta>/<banco>`: confirma os três, não só o nome do banco.
5. Estado sem falhas, ausências, edições ou desordem; toda migration pendente listada em `approved-migrations.txt`.
6. Depois de aplicar, o estado é verificado de novo.

Não existe reset, limpeza ou `migrate dev` nesse fluxo.

## Política de reinício do backend (`restart: on-failure:3`)

- Migration pendente ou banco inacessível: o container sai com erro, o Docker tenta 3 vezes e para (antes: repetia
  para sempre). O motivo fica no log do container.
- Falha transitória (Postgres ainda subindo): `check` tenta conectar 5 vezes com 2 s de intervalo, e o compose já
  espera `postgres`/`redis` saudáveis; as 3 tentativas do Docker cobrem o restante.
- Consequência: `on-failure` não religa o container quando o Docker Desktop reinicia. Depois disso rode
  `docker compose up -d`. Os demais serviços mantêm `restart: always`.
- As mudanças do compose só valem quando os containers são recriados (`docker compose up -d`); containers em
  execução continuam com a configuração antiga até lá (o script `prisma:deploy` antigo falha fechado).

## Testes

`backend/tests/migrationGuard.integration.test.ts` (PostgreSQL descartável; o compose é lido com `docker compose config`
e valores fictícios, sem tocar em containers).
