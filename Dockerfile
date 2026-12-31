# A imagem dos serviços — UMA, parametrizada pelo ponto de entrada.
#
# POR QUE UMA E NÃO DUAS. `apps/ehr` e `apps/pharmacy` rodam o mesmo runtime,
# instalam as mesmas dependências e copiam as mesmas pastas; a única diferença
# entre os dois Dockerfiles seria a última linha. Dois arquivos idênticos menos
# uma linha é a forma mais barata de eles divergirem — um ganha uma camada
# nova, o outro não, e ninguém descobre até o dia em que só um dos dois sobe.
#
# NÃO HÁ PASSO DE BUILD, e isso é decisão do repositório inteiro: o Node carrega
# os `.ts` pelo require-hook do swc (`tools/swc-register.cjs`), de modo que o
# arquivo que roda dentro do container é o MESMO que o leitor abre no editor.
# A contrapartida é que `@swc/core` é dependência de RUNTIME e não de
# desenvolvimento — e é por isso que o `yarn install` abaixo não usa
# `--production`: ele instalaria tudo menos o interpretador.
#
# A PINAGEM É POR DIGEST, como o Postgres e o RabbitMQ do compose. `node:24.21-alpine`
# é um ponteiro que muda sozinho; o digest não. A tag fica escrita ao lado
# porque digest não é legível — a tag diz o que é, o digest diz qual.
#
#   node:24.21-alpine -> Node 24.21.0, a mesma versão fixada no CI e em
#                        docs/arquitetura/04-plataforma-tecnologica.md
FROM node@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1

WORKDIR /app

# ─────────────────────────────────────────────────────────────────────────────
# 0. O `openssl`, e a razão de ele estar aqui.
#
# A Fase 3b gera o material TLS NA SUBIDA, nunca o versiona — certificado
# versionado carrega data de validade dentro e quebra o repositório sozinho em
# algum mês. O Node sabe VERIFICAR e PARSEAR certificado (`crypto.X509Certificate`)
# e não sabe EMITIR: não há API pública para assinar um X.509. As alternativas
# eram uma biblioteca de terceiros no `yarn.lock` ou o binário que toda
# distribuição tem; a segunda foi escolhida, e o custo é esta camada — a imagem
# `node:alpine` não traz o `openssl`.
RUN apk add --no-cache openssl

# ─────────────────────────────────────────────────────────────────────────────
# 1. As dependências, numa camada própria, antes do código.
#
# Mudar uma linha de TypeScript não deve reinstalar o node_modules inteiro. Os
# manifestos de TODOS os workspaces entram aqui porque o Yarn precisa deles
# para resolver os links entre os pacotes; copiar só o da raiz produziria um
# install que não conhece `@hospital/contracts`.
COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn/releases ./.yarn/releases
COPY packages/contracts/package.json   ./packages/contracts/package.json
COPY packages/domain/package.json      ./packages/domain/package.json
COPY packages/messaging/package.json   ./packages/messaging/package.json
COPY packages/persistence/package.json ./packages/persistence/package.json
COPY packages/saga/package.json        ./packages/saga/package.json
COPY packages/security/package.json   ./packages/security/package.json
COPY apps/ehr/package.json             ./apps/ehr/package.json
COPY apps/pharmacy/package.json        ./apps/pharmacy/package.json
COPY apps/laboratory/package.json      ./apps/laboratory/package.json
COPY apps/orchestrator/package.json    ./apps/orchestrator/package.json
COPY apps/gateway/package.json         ./apps/gateway/package.json
COPY apps/readmodel/package.json       ./apps/readmodel/package.json

# `--immutable` falha se o lockfile precisar mudar. Dentro de uma imagem Alpine
# isso só funciona porque `.yarnrc.yml` declara `supportedArchitectures` com
# `linux`/`musl` — sem aquilo, o binário nativo do swc não estaria no lockfile
# gerado no Windows e este passo quebraria. Ver o comentário lá.
RUN yarn install --immutable

# ─────────────────────────────────────────────────────────────────────────────
# 2. O código.
#
# `packages/` INTEIRO, e isso inclui DOIS CONTRATOS LIDOS EM RUNTIME:
# `packages/contracts/proto/pharmacy.proto`, carregado pelo
# `@grpc/proto-loader`, e `packages/contracts/graphql/laboratory.graphql`,
# carregado pelo `@apollo/server` no boot do Laboratório. Um Dockerfile que
# copiasse só os `.ts` subiria imagens que falham ao abrir a porta gRPC e a
# porta GraphQL, e a falha apareceria no BOOT e não no build. A lição é do
# plano do gRPC do repositório irmão; a Fase 3 a repetiu com o SDL porque o
# modo de falha é exatamente o mesmo.
#
# A exclusão de `*.md` em `.dockerignore` NÃO alcança `.graphql` — e isso está
# escrito aqui porque a pergunta "o contrato entrou na imagem?" é respondida
# por dois arquivos, não por um.
#
# `env/` entra porque `localEnvironment()` lê `env/*.env` como PISO e deixa o
# ambiente do processo vencer — e é o compose que fornece os valores que
# importam dentro da rede (`POSTGRES_HOST=postgres`, e não `localhost`).
COPY packages ./packages
COPY apps ./apps
COPY tools ./tools
COPY env ./env
COPY tsconfig.base.json tsconfig.json ./

# ─────────────────────────────────────────────────────────────────────────────
# 3. O ponto de entrada, escolhido pelo compose.
ARG SERVICE_ENTRY
ENV SERVICE_ENTRY=${SERVICE_ENTRY}

# `exec` NÃO É DETALHE: sem ele o `sh` continua sendo o PID 1 e o `SIGTERM` do
# `docker compose down` morre nele, sem chegar ao Node — o serviço seria morto
# por timeout, deixando conexões penduradas no Postgres e no RabbitMQ até o
# servidor expirá-las. Com `exec`, o Node substitui o `sh` e recebe o sinal.
CMD ["sh", "-c", "exec node --enable-source-maps -r ./tools/swc-register.cjs \"$SERVICE_ENTRY\""]
