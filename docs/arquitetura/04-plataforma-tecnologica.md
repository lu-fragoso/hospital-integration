# Passo 4 — Plataforma tecnológica

**Situação: pronto.** Escrito na Fase 0, porque é entrada e não relato. A
tabela ganha uma linha a cada fase que instala alguma coisa — e só então, pela
regra abaixo: dependência declarada sem consumidor é promessa de capacidade que
o repositório não tem.

Este é o passo que o plano chamava de "resolver as versões antes de escrever a
fase inteira". A tabela abaixo é o resultado: **o conjunto consistente, com
tudo instalado e rodando**, e não uma previsão.

---

## O conjunto resolvido

| Peça | Versão | Como foi verificada |
|---|---|---|
| Node | 24.21.0 | `node --version`; é o runtime do require-hook do swc e o fixado no CI |
| Yarn | 4.19.0, `nodeLinker: node-modules` | `packageManager` no `package.json`, release versionado em `.yarn/releases/` |
| TypeScript | **7.1.2** | Instalado e rodando `tsc --noEmit` sobre todos os workspaces |
| `@swc/core` | 1.16.32 | É o runtime: `tools/swc-register.cjs` transpila `.ts` direto, sem passo de build |
| Vitest · Vite | 5.1.2 · 7.3.8 | Suíte inteira, inclusive os testes contra o Postgres real |
| `pg` | 8.23.1 | Conexão por role, migrations e os testes de negação |
| `@grpc/proto-loader` | 0.8.1 | Carrega o `.proto` num teste que pina a numeração de campo |
| `dependency-cruiser` | 18.9.1 | Regra de dependência, com fixture negativa |
| Postgres | **17.12** | `postgres@sha256:84962f84…`, pinado por digest no compose |
| RabbitMQ | **4.4.2** | `rabbitmq@sha256:6b36488a…`, pinado por digest no compose |
| `amqplib` | 2.4.5 — instalado na Fase 1, com o código que o usa | Publish confirmado e consumo com `ack` manual, contra o broker do compose |
| `kysely` | 0.29.10 | Consulta tipada nos três serviços; migrations continuam SQL à mão |
| `@apollo/server` | **5.5.5** | Motor do GraphQL do Laboratório, carregado em CommonJS pelo require-hook; o transporte continua sendo `node:http` |
| `graphql` | **16.16.0** | O esquema é lido do SDL em `packages/contracts/graphql/` no boot |
| `dataloader` | **2.2.3** | Um conjunto por requisição; o N+1 é provado ligando e desligando o lote sobre a mesma consulta |
| `ws` | **8.23.4** | O servidor da 4033; os testes esperam por EVENTO, nunca por `sleep` |

**Por que `amqplib` não está no `package.json` deste commit.** Porque nada neste
commit publica ou consome mensagem. Uma dependência declarada sem consumidor é
exatamente o que o guarda de versão uniforme existe para não ter de resolver
depois, e é uma promessa de capacidade que o repositório não tem. O caminho
inteiro de que a Fase 1 precisa foi verificado em spike contra
`rabbitmq:4-alpine`: exchange `topic` durável, fila durável, binding por routing
key, canal de confirmação com `waitForConfirms()` e consumo com `ack` manual —
o publish foi confirmado pelo broker e a mensagem chegou íntegra. A dependência
entra na Fase 1, junto com o código que a usa.

---

## As colisões que o plano previa, e o que de fato aconteceu

| Previsão | Resultado |
|---|---|
| **NestJS × TypeScript 7** | **Nunca exercitada, e a razão deixou de ser adiamento.** Não há processo NestJS em commit nenhum: a borda HTTP é `node:http` por decisão declarada no passo 5, e a Fase 3 manteve essa decisão ao trazer o GraphQL — o `@apollo/server` entra como motor, não como servidor. A regra continua de pé para o gateway: resolver sem o pacote, **nunca** rebaixar o TypeScript |
| **`@apollo/server` 5 × TypeScript 7 × CommonJS** | **Resolvida.** O pacote publica build CommonJS e `require('@apollo/server')` funciona sob o require-hook do swc. Os tipos dele passam no `tsc --noEmit` com TS 7.1.2 sem nenhum ajuste |
| **Gateway de WebSocket registrado por fábrica** | **Não se aplica aqui, e isso está comentado no código.** A armadilha é do contêiner de DI do NestJS — `useFactory` faz o metatype ser a fábrica, nenhum handler é montado e o `upgrade` responde 404. Este repositório não tem contêiner de DI: o servidor da 4033 recebe o hub por parâmetro. O gatilho para a exceção voltar a valer é o gateway nascer sobre NestJS e expor WebSocket |
| `@swc-node/register` incompatível com TS 7 | **Confirmada, e já contornada.** O require-hook próprio (`tools/swc-register.cjs`) não depende do pacote `typescript` em momento nenhum — é o mesmo arquivo dos repositórios irmãos, com o parágrafo de escopo reescrito |
| Driver × runner de migration | **Resolvida — runner próprio.** Ver abaixo |
| `amqplib` × RabbitMQ 4 | **Resolvida em spike.** Funciona |
| `testcontainers` × Docker no Windows | **Não exercitada.** A suíte usa o Postgres do `docker compose`, que é o mesmo que o desenvolvedor sobe. Dois caminhos (um para o CI, outro para a máquina) seriam superfície divergindo, que é uma falha que este projeto já cometeu |
| Keycloak | Fora do caminho de teste por decisão. Chega no compose na Fase 3 |

---

## A decisão de runner de migration, com o critério declarado

O plano deixou em aberto entre `node-pg-migrate`, `umzug` e um runner próprio, e
fixou o critério antes de olhar as opções: **o runner precisa aplicar migrations
como roles diferentes.**

**Escolhido: runner próprio**, em `packages/persistence/src/runner.ts`.

`node-pg-migrate` e `umzug` assumem uma conexão para a vida do processo. Trocar
de role por arquivo significa trocar de **conexão** por arquivo, e nenhum dos
dois expõe isso sem reescrever a parte que importa. O caminho de menor
resistência com qualquer um deles seria aplicar tudo como superusuário — e aí o
repositório perderia justamente o que está demonstrando: que o dono do schema
consegue criar a própria tabela, e que ninguém mais consegue.

**O que o runner faz, e cada item é testado:**

- lê o role do cabeçalho `-- apply-as:` do próprio arquivo SQL, nunca do nome
  dele;
- abre **uma conexão por migration**, como aquele role, e **confere a
  identidade** (`current_user`, `session_user`, ausência de superusuário) antes
  de executar qualquer coisa;
- grava o ledger com o **admin**, num schema que nenhum role de aplicação
  alcança — se o serviço pudesse editar o ledger, o mecanismo que cria a
  fronteira seria modificável por quem a fronteira restringe;
- guarda o `sha256` do arquivo **cru** e recusa uma migration editada depois de
  aplicada.

**O custo declarado:** cerca de 150 linhas para manter, sem `down` e sem geração
automática de migration. `down` está ausente de propósito: rollback de DDL em
banco com dado é decisão operacional, não botão, e um `down` que ninguém roda é
código morto com aparência de rede de segurança.

---

## A decisão de acesso a dados

Migrations SQL escritas à mão. **Sem ORM.** Três razões:

1. `GRANT`, `REVOKE` e role por schema são SQL e não cabem numa DSL de ORM;
2. o teste do `JOIN` negado precisa de SQL cru;
3. o `clean-vs-ddd` já demonstra a troca de infraestrutura, então sofisticação
   de ORM não acrescentaria sinal aqui.

**Kysely para consulta tipada** continua sendo a decisão do plano, e ela **não
foi instalada nesta fase** pelo mesmo motivo do `amqplib`: não há consulta de
aplicação ainda. Os testes de permissão usam SQL cru de propósito — é o que eles
estão testando.

---

## Pinagem por digest, e por que ela não é zelo

As duas imagens do `docker-compose.yml` são referenciadas por `sha256`, nunca
por tag. `postgres:17-alpine` é um ponteiro: aponta para uma imagem hoje e para
outra no mês que vem sem que uma linha do repositório mude. A partir da Fase 1
há `results.json` versionado e guardado por `git diff --exit-code` no CI — uma
imagem que troca sozinha faria o guarda acusar uma diferença que ninguém
introduziu, e um guarda que acusa o que ninguém fez é desligado por incômodo.

---

## O que a plataforma NÃO tem, e está declarado

- **Sem vault.** Credenciais de fixture, versionadas, para dados sintéticos.
- **Sem Kubernetes.** `docker compose` basta; k8s aparece no passo 12 como
  topologia alternativa descrita, não executada.
- **Sem service mesh e sem tracing distribuído com ferramenta externa.** A
  reconstrução de uma saga falha é por log estruturado e id de correlação, e o
  custo disso é parte do que o benchmark de depurabilidade vai medir.
- **Sem medição de latência própria.** É a única coisa que poderia devolver a
  palavra "latência" a uma justificativa deste repositório, e ela é da Fase 6.
