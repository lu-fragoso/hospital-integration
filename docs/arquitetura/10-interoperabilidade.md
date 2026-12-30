# Passo 10 — Interoperabilidade

**Situação: pronto.** Escrito na Fase 3, quando os quatro estilos de API
passaram a existir ao mesmo tempo e um gateway passou a falar com todos.

A §7 lista **interoperabilidade** como condutor — *"sistemas heterogêneos, com
novos sistemas previstos"* — e esta é a fase em que a palavra deixa de ser uma
intenção: há quatro protocolos em produção, com quatro contratos de formas
diferentes, e uma decisão de autorização que vale para os quatro.

---

## Os quatro estilos, e o que cada um carrega

| Estilo | Onde | Contrato | O que ele resolve aqui |
|---|---|---|---|
| **REST** | `ehr` 4010 · `pharmacy` 4020 · `laboratory` 4030 · `orchestrator` 4040 · gateway 4000 | nenhum formal — JSON com validação na borda | Recurso identificável por URL, CRUD, previsibilidade para quem integrar depois |
| **gRPC** | `pharmacy` 4021 · gateway 4001 | `packages/contracts/proto/pharmacy.proto` | Comando entre serviços, com contrato forte e stub gerado |
| **GraphQL** | `laboratory` 4032 · gateway 4000 (`/graphql`) | `packages/contracts/graphql/laboratory.graphql` | A visão composta de um exame numa ida só |
| **WebSocket** | `laboratory` 4033 · gateway 4000 (`/notifications`) | `packages/contracts/src/laboratory-notifications.ts` | O servidor empurra "resultado pronto" |

**A escolha de cada um está rastreada em `docs/traceability.json`**, com a
medição irmã que a sustenta e as ressalvas coladas — e, onde não há medição,
com o status que obriga o README a dizer isso com essas palavras. Esse arquivo
é conferido pelo CI contra o artefato REAL do repositório irmão, no commit
pinado.

---

## O contrato é um arquivo, e ele é lido em runtime

`.proto` e SDL do GraphQL **vivem em `packages/contracts/` e são lidos do disco
no boot**. A consequência é de empacotamento e já custou uma rodada no
repositório irmão: um `Dockerfile` que copie só os `.ts` sobe uma imagem que
falha ao abrir a porta — e **a falha aparece no boot, não no build**.

Há guarda para isso: um teste lê o `Dockerfile` (procurando `COPY packages ./packages`)
e o `.dockerignore` (nenhuma linha que exclua `graphql` ou `proto`). A exclusão
de `*.md` no `.dockerignore` **não** alcança `.graphql`, e isso está escrito
onde a pergunta é feita, porque ela é respondida por dois arquivos e não por um.

**Um contrato, dois lados, um carregador.** O servidor da Farmácia e os
clientes carregam o mesmo `.proto` com as mesmas opções, pela mesma função.
`keepCase`, `longs`, `enums`, `defaults` e `oneofs` mudam a **forma** do objeto
JavaScript que atravessa o fio: um lado com `keepCase: true` e o outro sem
produzem `saga_id` de um lado e `sagaId` do outro — os dois compilam, os dois
sobem, e o campo chega vazio.

---

## O gateway fala os quatro, e é por isso que ele existe

Um sistema que se integra a outro não escolhe o protocolo do outro. A entrada
única da plataforma precisa, então, falar tudo o que ela expõe:

- **REST e GraphQL** na mesma porta 4000, pelo mesmo servidor `node:https`,
  pelo mesmo roteador.
- **WebSocket** na 4000, pelo `upgrade` em `/notifications`. O gateway **termina
  o socket do cliente e abre outro** para o Laboratório, repassando as
  mensagens. Ele não é um túnel: cada empurrão passa por uma decisão de
  autorização.
- **gRPC na 4001**, com um servidor que implementa o MESMO
  `PharmacyCommandService` e repassa a mensagem **intacta**. Ele não lê campo:
  um procurador que lesse teria opinião sobre o contrato, e duas opiniões sobre
  um contrato é a quarta falha deste projeto.

O desvio de porta (4001) está declarado no passo 6 e em `env/host.env`.

---

## A tradução de erro, e por que ela é o lugar onde a interoperabilidade falha

Cada protocolo tem o seu vocabulário de falha, e a mesma situação precisa dizer
a mesma coisa nos quatro. É aqui que sistemas heterogêneos divergem sem que
ninguém note:

| Situação | REST | GraphQL | WebSocket | gRPC |
|---|---|---|---|---|
| Sem token, ou token recusado | `401` | `401` | `401` **antes** do `upgrade` | `UNAUTHENTICATED` |
| Autorizado e recusado | `403` | `403` | `{"type":"error"}` e fecha | `PERMISSION_DENIED` |
| Auditoria falhou | `503` | `503` | fecha, sem entregar | `UNAVAILABLE` |
| Circuito aberto | `503` | `503` | — | `UNAVAILABLE` |
| Serviço de baixo caiu | `502` | `502` | — | o código do serviço |
| Recusa de regra do serviço | o status do serviço | o status do serviço | — | o código do serviço |

Duas linhas merecem nota:

**O 401 do WebSocket acontece antes do handshake.** Um socket aceito e fechado
depois já é um socket que existiu; com a recusa antes, a resposta é um `401`
HTTP comum, que é o que um cliente consegue ler.

**A recusa de regra atravessa com o código do serviço.** Traduzir um
`FAILED_PRECONDITION` da Farmácia em `INTERNAL` faria o mediador deixar de
distinguir "estoque insuficiente" de "a rede caiu" — e essa distinção é
precisamente de que a saga depende.

---

## A armadilha do 200 que não é sucesso

GraphQL não usa o status para dizer que deu errado. Um resolver que lança, um
identificador que não existe, um campo nulo onde o esquema diz `!` — tudo volta
`200 OK` com `errors` no corpo. O repositório irmão encontrou isso medindo, e
publicou um número tirado de um caminho de erro como se fosse o caminho bom.

| Caso | Resposta | Quem pega |
|---|---|---|
| exame inexistente | **200** `{"data":{"exam":null}}` | o cliente recusa `data` nulo |
| banco fora do ar | **200** com `errors` | o cliente recusa `errors` não vazio |
| consulta malformada | **400** com `errors` | o cliente recusa pelo status |

A única defesa que funciona é **o cliente recusar**, e `graphqlQuery` confere as
três coisas. **O gateway não "corrige" o status**: ele repassa o corpo como
veio, inclusive o 200 com erro dentro. Um gateway que o traduzisse quebraria
todo cliente que já sabe disso.

---

## Uma decisão de autorização, quatro aplicações

Esta é a parte do passo 10 que o passo 9 detalha, e ela pertence aos dois: a
interoperabilidade real não é falar quatro protocolos, é **dizer a mesma coisa
nos quatro**.

`e2e/cross-transport-conformance.spec.ts` roda a mesma matriz (papel × recurso
× relação) contra os quatro e falha se as decisões divergirem. Há duas
asserções distintas: cada transporte contra a **tabela**, e os transportes
**entre si**.

E a trilha de auditoria registra a mesma leitura feita por REST, por GraphQL e
por WebSocket em três linhas que diferem **apenas na coluna `transport`** — o
que torna a conformidade auditável depois do fato, e não só no teste.

---

## A forma do dado atravessando a fronteira

Três decisões que só aparecem quando o mesmo valor passa por protocolos
diferentes:

- **`numeric` atravessa o contrato como `String`.** Decimal exato não vira
  binário no único lugar do sistema em que o número é resultado clínico. É a
  decisão de `type-parsers.ts` chegando até o SDL, e a comparação com a faixa
  de referência é feita em inteiro escalado.
- **`date` é dia de calendário, não instante.** `requested_on` e `reported_on`
  são fato clínico; convertê-los para `timestamptz` acrescentaria um fuso que
  ninguém pediu.
- **`patient_id` é texto e não chave estrangeira** no Laboratório. O Postgres
  recusaria a referência, porque `laboratory_app` não enxerga `ehr`. É a
  fronteira aparecendo no DDL.

---

## Acrescentar um sistema novo: o que custa

O condutor diz "novos sistemas previstos". O que isso custa hoje, por extenso:

| Se o sistema novo… | Custa |
|---|---|
| **consome** uma leitura existente | nada além de um papel no realm e uma linha na matriz de política |
| **expõe** um recurso novo | um `Resource` em `packages/security`, as linhas da matriz (e as 72 casas viram 96), uma rota no gateway com política, e a cobertura fica vermelha até ela existir |
| **fala um protocolo novo** | um fronte no gateway chamando `decide`, mais uma coluna no `CHECK` de `audit.access_log`, mais uma sonda na matriz de conformidade |
| **precisa de um evento** | um tipo em `EVENT_TYPES` e um assinante — e o gerador do `saga-debuggability` recusa publicar se o tipo novo ficar sem publicador ou sem assinante |

A parte barata é a primeira; a cara é a terceira, e é a honesta: **cada
protocolo novo é um ponto de aplicação novo**, e o que impede a divergência é a
matriz de conformidade ficar vermelha, não a boa vontade de quem escreve.

---

## O que este passo não resolve

- **Versionamento de contrato.** Há `payloadVersion` no envelope de evento e
  `v1` no pacote do `.proto`. Não há uma segunda versão de nada, não há
  negociação, e nenhum teste exercita um consumidor antigo contra um produtor
  novo. "Contrato versionado" aqui significa "o campo existe", não "a
  compatibilidade está provada".
- **Descoberta de serviço.** Endereços vêm do ambiente. Não há registro, não há
  resolução dinâmica.
- **Negociação de conteúdo.** Tudo é JSON ou protobuf, decidido pela rota. Sem
  `Accept`, sem XML, sem HL7/FHIR — e **a ausência de FHIR é a mais relevante**
  num sistema hospitalar: o domínio aqui é sintético e o contrato é próprio, o
  que um sistema de verdade não poderia assumir.
- **Idempotência no gateway.** Ela existe entre serviços, pelo inbox com chave
  de deduplicação. O gateway não deduplica: um `POST` repetido pelo cliente
  chega duas vezes ao serviço, e é o serviço que decide.
