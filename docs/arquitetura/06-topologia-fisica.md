# Passo 6 — Topologia física

**Situação: pronto.** Escrito na Fase 3, quando o gateway nasceu e a plataforma
passou a ter uma entrada. Ele descreve **o que o `docker-compose.yml` sobe**, e
é cruzado com aquele arquivo por um guarda: um serviço citado aqui que não
exista no compose é erro de build (`scripts/architecture-document.spec.ts`).

---

## Os nós, como eles sobem

```
                       ┌──────────────────────────────────────────┐
   host                │            rede do compose               │
                       │                                          │
  :4000 HTTPS ─────────┼──► gateway ──► ehr          :4010 HTTPS   │
  :4001 gRPC ──────────┼──►    │    ──► pharmacy     :4020 HTTPS   │
                       │       │    ──► pharmacy     :4021 gRPC/TLS│
  :4080 HTTP ──────────┼──► keycloak│──► laboratory  :4030 HTTPS   │
                       │       │    ──► laboratory   :4032 HTTPS   │
  :45432 ──────────────┼──► postgres│──► laboratory  :4033 WSS     │
  :45672 ──────────────┼──► rabbitmq│──► orchestrator:4040 HTTPS   │
                       │                                          │
                       │   orchestrator ──► ehr (REST/TLS)        │
                       │   orchestrator ──► pharmacy (gRPC/TLS)   │
                       │   ehr ⇄ pharmacy ⇄ orchestrator (AMQP)   │
                       └──────────────────────────────────────────┘
```

| Serviço do compose | Imagem | Portas publicadas ao host |
|---|---|---|
| `tls` | construída (ponto de entrada `packages/security/src/tls-cli.ts`) | nenhuma — ele **termina** |
| `postgres` | `postgres@sha256:…` (17.12) | `45432 → 5432` |
| `rabbitmq` | `rabbitmq@sha256:…` (4.4.2) | `45672 → 5672` |
| `keycloak` | `quay.io/keycloak/keycloak@sha256:…` (26.4) | `4080 → 8080` |
| `ehr` | construída | **nenhuma** |
| `pharmacy` | construída | **nenhuma** |
| `laboratory` | construída | **nenhuma** |
| `orchestrator` | construída | **nenhuma** |
| `readmodel` | construída | **nenhuma** |
| `gateway` | construída | `4000 → 4000`, `4001 → 4001` |

**Todas as imagens de terceiros pinadas por digest, nunca por tag móvel.** Uma
tag `:latest` que muda sozinha troca o ambiente debaixo de um `results.json`
versionado, e o guarda de diff do CI acusaria uma diferença que ninguém
introduziu.

---

## A única entrada, e por que isso é um comando que falha

Os quatro processos de negócio **não publicam porta ao host no perfil padrão**.
Não há flag para desligar, não há middleware a confiar: a porta simplesmente
não está mapeada.

```
$ curl -s --max-time 5 http://localhost:4010/health
curl exit=7                                   # Failed to connect to host
$ curl -s --max-time 5 --cacert ./.tls/internal-ca.crt https://localhost:4000/health
{"service":"gateway","status":"up"}
```

O CI roda esse laço sobre **sete** portas (4010, 4020, 4021, 4030, 4032, 4033,
4040) e falha se alguma responder, e em seguida confere que a 4000 responde —
sem a segunda metade, "os serviços não publicam porta" passaria verde numa
plataforma que não subiu.

Para alcançá-los do host — `yarn demo:saga` e `yarn demo:laboratory` precisam
disso — há a **sobreposição** `docker-compose.dev.yml`, que muda duas coisas:
publica as portas internas e liga o injetor de falha. Ela é sobreposição e não
perfil porque perfil do Compose seleciona **serviço**, não mapeamento de porta.

---

## O desvio da tabela de portas do plano, declarado

A tabela do plano dá ao gateway a **4000 e só**. Ele usa **duas**: 4000 (HTTPS,
REST + GraphQL + o `upgrade` do WebSocket) e **4001 (gRPC)**.

gRPC é HTTP/2 com enquadramento próprio, e o `@grpc/grpc-js` traz o seu próprio
servidor: não há como multiplexá-lo com o `node:https` que atende REST na mesma
porta. As opções eram **não expor gRPC pelo gateway** — e aí "o gateway é a
única entrada" seria falso para um dos quatro transportes — ou abrir uma
segunda porta na faixa dele. A segunda é a que mantém a afirmação verdadeira.

É o mesmo tipo de desvio que a Fase 3 já registrou uma vez, quando o mediador
saiu da 4030 para a 4040: **quando o plano e o sistema discordam, o que muda é
o que não estava no plano**, e a diferença fica escrita.

---

## A ordem de subida, e o que ela impõe

O Compose não sobe tudo ao mesmo tempo, e as condições não são zelo:

```
tls (termina)  ──►  ehr, pharmacy, laboratory, orchestrator  ──►  gateway
postgres (healthy) ─┘                                             │
rabbitmq (healthy) ─┘                                             │
keycloak (healthy) ───────────────────────────────────────────────┘
```

- **`tls` com `service_completed_successfully`.** Ele roda uma vez, escreve uma
  CA interna e um certificado por processo, e sai. Todos precisam confiar na
  **mesma** raiz: cinco processos gerando cada um a sua produziriam cinco
  raízes e nenhuma conversa.
- **`postgres` e `rabbitmq` com `service_healthy`.** Sem isso, um serviço sobe
  assim que o CONTAINER existe — que é antes de o banco aceitar conexão — e
  morre com `ECONNREFUSED` numa corrida que só aparece em máquina fria.
- **`keycloak` com `service_healthy`.** O gateway busca o JWKS; um gateway que
  subisse antes do realm existir responderia 401 a tudo até a primeira busca
  bem-sucedida.
- **`orchestrator` depois de `ehr` e `pharmacy`.** Ele abre o canal gRPC na
  subida.

**As migrations NÃO rodam aqui.** Elas são aplicadas de fora, uma conexão por
arquivo, pelo role que cada arquivo declara (`yarn db:migrate`). Um serviço que
migrasse o próprio schema na subida precisaria de poder para isso, e a corrida
entre dois serviços subindo juntos seria resolvida por sorte.

---

## O material TLS, e por que ele é um diretório do host

`./.tls` é montado nos containers em `/certs`. A alternativa — um volume
nomeado — deixaria a CA do lado de dentro do Docker, e `yarn demo:gateway`,
`yarn evidence:trust-roots` e qualquer `curl` do README precisariam copiá-la de
lá antes de conseguirem falar com o gateway.

`.tls/` está no `.gitignore`, e isso é regra do plano: **certificado nunca é
versionado**, porque ele carrega data de validade dentro e quebraria o
repositório sozinho em algum mês.

---

## O que é topologia e o que é modelado

**Construído:** tudo o que está na tabela acima, subindo com
`docker compose up -d --build --wait`.

**Modelado, e declarado como tal:**

- **Separação física dos bancos.** Uma instância Postgres atende aos seis
  schemas. O gatilho nominal para separar está no
  [ADR-003](../adr-003-persistencia-logica-vs-fisica.md), com cinco condições —
  e o custo que a decisão cobra hoje, o **domínio de falha compartilhado**,
  está escrito lá e no passo 7.
- **Réplicas.** Um processo por serviço. A entrega do WebSocket é **por
  processo**: um laudo emitido na réplica A não alcançaria um cliente conectado
  à réplica B, e o gatilho para pôr o broker no meio é a segunda réplica.
- **Kubernetes.** Fora de escopo pela §7.10. Ele aparece no passo 12 como
  topologia alternativa descrita, não executada.
- **Duas raízes de certificação.** Hoje a mesma CA interna assina o certificado
  da borda e os dos serviços. Em produção a borda viria de uma CA pública e a
  interna de um PKI próprio; o gatilho é a primeira ponta exposta fora da rede
  do compose. Está no passo 9.
- **Keycloak com banco próprio.** Ele roda `start-dev` com H2 dentro do
  container, e o realm é reimportado a cada subida. É demonstração declarada:
  ver o passo 9.

---

## O que este passo não descreve

- **Rede.** Uma rede padrão do Compose, sem segmentação, sem política entre
  serviços. "O gateway é a única entrada" é propriedade de **publicação de
  porta**, não de firewall: qualquer processo dentro da rede alcança qualquer
  serviço. Fechar isso é política de rede, e ela não existe aqui.
- **Recursos.** Nenhum limite de CPU ou memória é declarado em container
  nenhum.
- **Observabilidade.** Sem tracing distribuído, sem coletor de métricas. O que
  existe é log em stdout e a trilha de auditoria no Postgres.
- **Alocação a nós físicos.** É o passo 12, e ele chega na Fase 6, com o
  sistema inteiro à vista.
