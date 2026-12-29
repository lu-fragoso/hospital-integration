# Hospital Integration Platform

> Integração entre sistemas hospitalares autônomos, cada fluxo usando o estilo de API que ele realmente pede.
> **Status: Fase 1 — dois serviços e uma transação feliz.** O EHR e a Farmácia rodam como **processos separados**, com bases logicamente separadas, trocando a prescrição por gRPC, com **outbox transacional e inbox com deduplicação**. E o **artefato do problema da §7.3** está commitado aqui, três fases antes da solução. **A SAGA e o CQRS são planejados, não presentes**: nada neste repositório compensa, não há log de saga, não há injeção de falha e não há modelo de leitura. Não há Laboratório, não há Gateway, não há autenticação e não há front-end. Ver [o que existe e o que não existe](#o-que-existe-neste-commit).
> **Dados sintéticos.** Nenhum dado real de paciente é usado, armazenado ou processado neste projeto.

## O que este repositório mostra hoje

A espinha narrativa começa por um **problema**, não por uma solução. O problema
é o preço da autonomia de dados, e ele é executável.

```bash
docker compose up -d --wait   # Postgres, RabbitMQ, EHR e Farmácia
yarn db:migrate               # uma conexão por migration, como o role que ela declara
yarn evidence:denied-join     # o problema
yarn benchmark:patient-history # o problema, medido e versionado
```

Saída real, colada de uma execução:

```
Connected identity (this is asserted by the suite, not just printed here):
  {"current_user":"ehr_app","session_user":"ehr_app","is_superuser":false}

$ SELECT id, medication_id FROM ehr.prescription_items  -- its own schema
  OK   [{"prescription_id":"PRE-00001","medication_id":"MED-00001","quantity":2},{"prescription_id":"PRE-00002","medication_id":"MED-00002","quantity":1}]

$ SELECT * FROM pharmacy.stock_items  -- another service
  DENIED  SQLSTATE 42501 — permission denied for schema pharmacy

$ JOIN ehr.prescriptions x pharmacy.stock_items  -- the query nobody can run
  DENIED  SQLSTATE 42501 — permission denied for schema pharmacy

$ UPDATE audit.access_log SET decision = 'deny'  -- append-only
  DENIED  SQLSTATE 42501 — permission denied for table access_log

--- and the control, which is what makes the denials mean something ---

$ the very same JOIN, as a role that may cross both schemas
  OK   [{"prescription_id":"PRE-00001","medication_id":"MED-00001","prescribed":2,"in_stock":40},{"prescription_id":"PRE-00002","medication_id":"MED-00002","prescribed":1,"in_stock":25}]

The query is well formed. The data is there. What stops it is permission.
Nothing in this repository solves that yet — CQRS arrives in phase 4.
```

Três coisas, e a terceira é a que vale:

1. **O `JOIN` entre dois serviços não fica "mais difícil". Ele não roda.** O
   Postgres recusa com `42501`, e é o código de erro — nunca a mensagem, que
   muda com locale e versão — que o teste assere.
2. **A conexão é conferida antes de qualquer negação ser aceita como negação.**
   `current_user`, `session_user` e a ausência de superusuário. Um teste de
   permissão conectado como superusuário jamais fica vermelho, e seria o verde
   mais confortável e mais inútil deste repositório.
3. **A mesma consulta, por um papel que pode atravessar, devolve as linhas.** É
   o controle que transforma a recusa em evidência: a consulta é legítima, os
   dados estão lá, e o que a impede é permissão.

O CQRS, que é a solução, chega na Fase 4. Até lá o problema fica publicado
**sem solução**, e isto está escrito de propósito.

### E a mesma prescrição atravessando os dois serviços

`yarn demo:prescription`, contra os quatro containers de pé. Saída real:

```
1. The EHR issues it. The aggregate ported from clean-vs-ddd evaluates the clinical
   invariants, and state and event are committed in the SAME transaction.
  POST http://localhost:4010/prescriptions
  201  {"prescriptionId":"PRE-00003","sagaId":"SAGA-00003","status":"pending","eventId":"EVT-EHR-00001"}
       ^ the answer says PENDING. Nothing was dispensed yet, and the HTTP call did not
         wait for the pharmacy. That is the outbox doing its job.

2. The messaging pump is driven EXPLICITLY. No timer, no sleep: each drive publishes
   what is pending and drains what has arrived, and the loop stops by exhaustion.
  drive 1  ehr      published [EVT-EHR-00001]  handled [EVT-EHR-00001]
           pharmacy published [EVT-PHA-00001, EVT-PHA-00002]  handled []
  drive 2  ehr      published [EVT-EHR-00002]  handled [EVT-PHA-00002]
           pharmacy published []  handled []
  drive 3  ehr      published []  handled []
           pharmacy published []  handled []

3. The EHR side of the story, read from the EHR.
  GET  http://localhost:4010/prescriptions/PRE-00003
  200  {"prescriptionId":"PRE-00003","patientId":"PAT-0001","prescriberCrm":"CRM/MG 100001","issuedOn":"2026-03-01","status":"fulfilled","sagaId":"SAGA-00003","dispensationId":"DSP-00001","items":[...]}

4. The pharmacy side, read from the pharmacy — by PRESCRIPTION id, because the
   pharmacy has no notion of a patient.
  GET  http://localhost:4020/dispensations?prescriptionIds=PRE-00003
  200  {"dispensations":[{"dispensationId":"DSP-00001","prescriptionId":"PRE-00003","reservationId":"RSV-00001"}]}
  GET  http://localhost:4020/stock?medicationIds=MED-00001
  200  {"items":[{"medicationId":"MED-00001","label":"Medicamento Sintetico A","quantity":38,"reserved":0,"available":38}]}

THIS IS NOT A SAGA. Nothing here compensates, there is no saga log and no fault can
be injected. If ConfirmDispensation had failed, the reservation would stay held and
the prescription would stay pending. Phase 2 is what closes that hole.
```

**O que move as mensagens é uma chamada, nunca um temporizador.** Não há
`setInterval`, não há `sleep` e não há daemon: `POST /internal/messaging/pump`
publica o que está pendente e drena o que chegou, e o laço para por exaustão. Um
caminho só — o mesmo que a suíte, o benchmark e o container usam —, porque dois
caminhos é como o que o CI exercita passa a divergir do que o desenvolvedor
roda. O custo está declarado: um sistema de produção precisaria de um agendador,
e ele não é desta fase.

### E o custo da autonomia, medido

`benchmark/patient-history/` responde "o histórico completo de um paciente" sem
o `JOIN` que não existe mais, e grava o preço num artefato versionado que
regenera byte a byte.

| | |
|---|---|
| Requisições | `2` <!-- hi:results[patient-history].strategies.fan_out.requests --> |
| Delas, paralelizáveis | `0` <!-- hi:results[patient-history].strategies.fan_out.parallelisableRequests --> |
| Bytes de resposta | `791` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.total --> |
| Serviços que precisam estar de pé | `2` <!-- hi:results[patient-history].strategies.fan_out.servicesThatMustBeUp --> |
| SQLSTATE do `JOIN` negado, gravado dentro do JSON | `42501` <!-- hi:results[patient-history].deniedJoin.sqlstate --> |

Nenhuma das duas requisições é paralelizável, e essa é a descoberta: a Farmácia
não tem o conceito de paciente, então a lista de prescrições só pode vir do
Prontuário. A **leitura rasgada** está lá também, forçada por barreira explícita
e não por corrida, com o controle que mostra que sem a escrita interleavada o
resultado é consistente. E o número de serviços foi medido **derrubando um**.

O README daquele diretório diz, neste commit: *"este é o custo; nada neste
repositório o resolve ainda"*.

## O problema

Um hospital opera sistemas autônomos, cada um responsável por um aspecto do cuidado ao paciente:

| Sistema | Responsabilidade |
|---|---|
| **EHR** (Registros Médicos Eletrônicos) | Repositório central: histórico, diagnósticos, terapias anteriores, alergias |
| **Laboratório** | Execução de análises e emissão de laudos |
| **Farmácia** | Estoque de medicamentos e prescrições |

Eles precisam conversar. A tentação é padronizar tudo em REST e seguir a vida — e é exatamente aí que a integração começa a apodrecer, porque os fluxos têm exigências opostas.

> **Nota de escopo.** O cenário original da disciplina inclui um quarto sistema, de **Agendamento**. Ele foi cortado deliberadamente: seu fluxo principal — agendamento urgente via WebSocket — demonstra a mesma capacidade que a notificação de resultado de exame do Laboratório. Seria 25% a mais de trabalho repetindo uma demonstração já existente. Nenhum padrão se perde com o corte. Retorna como extensão se houver fôlego ao final.

## Por que este domínio

Foi escolhido por três razões, e a terceira é a que mais importa:

1. É um domínio com **contextos limitados naturais** — cada sistema tem vocabulário próprio e dono próprio.
2. Tem **dado sensível de verdade**, o que torna autenticação, autorização, criptografia em trânsito e trilha de auditoria requisitos reais, não enfeite.
3. Tem uma **transação distribuída legítima**. A prescrição de um medicamento atravessa EHR → Farmácia → baixa de estoque. Se o estoque não atende, a prescrição precisa ser compensada. Isso justifica SAGA porque o negócio exige — não porque o padrão é bonito.

Esse terceiro ponto é deliberado. Demonstrar SAGA num domínio que não precisa dele prova o oposto de competência arquitetural.

## Mapa de decisões por fluxo

Cada escolha aponta para a medição feita no [`api-styles-lab`](https://github.com/lu-fragoso/api-styles-lab).
A coluna **Lastro** diz o que sustenta cada linha, **com a ressalva colada** —
uma citação que publica a vantagem e esconde o preço dela mente por omissão.

Cada linha é conferida por `scripts/check-traceability.ts`, que roda dentro do
`yarn test`: ele resolve o número citado dentro do `results.json` **real** do
repositório irmão, no commit pinado em [`docs/traceability.json`](docs/traceability.json),
e fica vermelho se divergir.

| Fluxo | Estilo | Por quê | Lastro |
|---|---|---|---|
| Prescrição: EHR → Farmácia | **RPC / gRPC** | É um comando, não um recurso: o contrato recusa em tempo de compilação uma chamada que um `POST` com corpo solto aceitaria | <!-- traceability:transport.prescription.grpc --> Payload binário contra JSON: razão `0.3892` <!-- hi:decisions[transport.prescription.grpc].value -->, isto é `2.57` <!-- hi:decisions[transport.prescription.grpc].derived.timesSmaller.value --> vezes menor — **mas** sob gzip nos dois lados a razão sobe para `0.8229` <!-- hi:decisions[transport.prescription.grpc].caveats.gzip.value --> e a vantagem cai para `1.22` <!-- hi:decisions[transport.prescription.grpc].caveats.gzip.derived.timesSmaller.value -->, e o gateway **vai** comprimir |
| Notificação de resultado de exame | **WebSocket** | O Laboratório empurra assim que fica pronto, em vez de o cliente perguntar em ciclo | <!-- traceability:transport.exam-notification.websocket --> Descobrir uma mudança de estado custou razão de requisições `0.125` <!-- hi:decisions[transport.exam-notification.websocket].value --> entre push e polling — **mas** a unidade é o ciclo de polling, nunca o milissegundo, e a bancada tinha `1` <!-- hi:decisions[transport.exam-notification.websocket].caveats.oneClient.value --> cliente |
| Visão composta de um exame (dentro do Laboratório) | **GraphQL** | Uma requisição no lugar de cinco para montar a mesma visão | <!-- traceability:transport.exam-composed-view.graphql --> `5` <!-- hi:decisions[transport.exam-composed-view.graphql].value --> idas e voltas contra `1` <!-- hi:decisions[transport.exam-composed-view.graphql].companions.graphqlRoundtrips.value --> — **mas** `1787` <!-- hi:decisions[transport.exam-composed-view.graphql].caveats.sortingBias.value --> dos bytes do lado REST vêm de uma ordenação que falta no nível 2, e sem o viés seriam `485` <!-- hi:decisions[transport.exam-composed-view.graphql].caveats.withoutBias.value --> B contra 500 B; e o GraphQL cobra N+1: `51` <!-- hi:decisions[transport.exam-composed-view.graphql].caveats.nPlusOne.value --> chamadas de repositório para listar 50 exames |
| Sincronização cadastral do paciente | **REST** | Recurso identificável por URL, CRUD puro, fácil de estender a novos sistemas | <!-- traceability:transport.patient-sync.rest --> **Convenção.** Escolha por uniformidade e previsibilidade para quem integrar depois |

**Sobre velocidade, e esta é uma correção em relação ao que este README dizia
antes.** A versão anterior justificava o gRPC por *"baixa latência"*. O
`api-styles-lab` mediu latência desde então, com k6, e o resultado **não
sustenta** essa justificativa: naquela bancada o gRPC tem a maior mediana em
todas as comparações de p50 de que participa. A escolha do gRPC aqui é de
**força de contrato e tamanho de payload**, e a palavra "latência" não aparece
na linha dele — há um guarda que a recusa, em `docs/traceability.json`, campo
`forbiddenInReadmeLine`.

> A visão composta do **Laboratório** (exame + paciente + requisitante +
> anteriores) e o **histórico completo do paciente** são duas coisas
> diferentes, e confundi-las desmonta a narrativa. A primeira é intra-serviço e
> é o caso do GraphQL. A segunda atravessa serviços e é o caso do CQRS — que
> ainda não existe aqui.

## O que existe neste commit

| Peça | Estado |
|---|---|
| Monorepo Yarn 4 Workspaces, com guarda de versão uniforme de dependência | **Construído** |
| Postgres com um schema e um role por serviço, sem concessão cruzada | **Construído** |
| Trilha de auditoria append-only imposta por `REVOKE`, com dono separado | **Construído** |
| Migrations SQL aplicadas **cada uma pelo role que a declara** | **Construído** |
| Contratos de prescrição (`.proto`) e os quatro eventos do caminho feliz | **Construído** |
| Agregado `Prescription`, portado do `clean-vs-ddd` com verificação de deriva | **Construído** |
| Rastreabilidade mecanizada + guarda de prosa com âncoras | **Construído** |
| **EHR** — REST de cadastro e emissão, prescrição em forma DDD, schema `ehr` como `ehr_app` | **Construído** |
| **Farmácia** — estoque, reserva, dispensação, servidor gRPC na 4021, schema `pharmacy` como `pharmacy_app` | **Construído** |
| **Outbox transacional** — estado e evento na mesma transação, relay publicando depois | **Construído** |
| **Inbox com deduplicação** — mensagem de broker e comando gRPC, um mecanismo só | **Construído** |
| Caminho feliz ponta a ponta, com os dois serviços em **processos separados** | **Construído** |
| **`benchmark/patient-history/`** — o custo da autonomia de dados, medido e versionado | **Construído** |
| Documento de arquitetura, passos 1 a 4, 5 e 7 | **Construído** |
| `docker compose up --build` com quatro containers | **Construído** |
| **SAGA, compensação, log de saga, injeção de falha, DLQ** | **Planejado — Fase 2** |
| **CQRS e modelo de leitura** | **Planejado — Fase 4** |
| Laboratório, Gateway | Ainda não implementado |
| Autenticação, RBAC, TLS, auditoria de leitura | Ainda não implementado |
| Micro frontends | Ainda não implementado |
| Medição de latência própria | Ainda não implementado |

**O que "planejado, não presente" significa aqui, por extenso.** O caminho que
atravessa os dois serviços tem quatro passos e nenhuma compensação: se
`ConfirmDispensation` falhasse depois de `ReserveStock` ter funcionado, a
reserva ficaria `held` para sempre e a prescrição ficaria `pending`. Não existe
tabela que diga em que passo um fluxo parou, não há como injetar falha, e
nenhum teste desta fase pode ser citado como evidência de compensação. O
medicamento de estoque deliberadamente insuficiente já está no seed — ele é o
insumo da Fase 2 e **não é usado por nada aqui**, e há um teste que assere isso.

## Requisitos arquiteturais

Elicitados como **condutores arquiteturais**, no vocabulário da disciplina, e
detalhados com cenário de qualidade e resposta arquitetural em
[`docs/arquitetura/02-condutores-arquiteturais.md`](docs/arquitetura/02-condutores-arquiteturais.md):

- **Segurança** — autenticação e autorização robustas, OAuth 2.0, criptografia em trânsito, validação rigorosa de entrada, auditoria contínua
- **Interoperabilidade** — sistemas heterogêneos, com novos sistemas previstos
- **Confiabilidade** — resultado de exame não pode se perder
- **Extensibilidade** — adicionar um novo sistema não pode exigir reescrever os existentes

## Padrões aplicados

A tabela diz o que cada um resolve e em que fase ele chega. **Só um deles está
construído**, e as outras linhas não são promessa disfarçada de progresso.

| Padrão | Onde | Para quê | Estado |
|---|---|---|---|
| **Database per Service** | Todos | Autonomia de dados; bases logicamente separadas | **Construído — a fronteira é imposta pelo banco** |
| **Outbox transacional / Inbox** | Entre o EHR e a Farmácia | Não existir estado sem o seu evento, nem efeito duas vezes | **Construído na Fase 1** |
| **SAGA** | Prescrição → estoque → dispensação | Consistência eventual sem transação distribuída; compensação quando o estoque falha | **Planejado — Fase 2** |
| **API Gateway** | Entrada única | Autenticação antes de rotear para os serviços | Planejado — Fase 3 |
| **Circuit Breaker** | Chamadas entre serviços | Impedir que um sistema lento derrube a cadeia | Planejado — Fase 3 |
| **CQRS** | Consultas sobre o histórico do paciente | Separar leitura pesada da escrita transacional | **Planejado — Fase 4** |

As duas variantes de SAGA — **coreografia** e **orquestração** — serão implementadas e comparadas, não apenas citadas. Há uma eficiência deliberada nisso: coreografia é o padrão **Broker** e orquestração é o padrão **Mediator**, do Capítulo 6 do livro da disciplina. Uma implementação demonstra dois conteúdos da ementa.

<!-- traceability:saga.variant-comparison --> A comparação entre elas não é sobre elegância. É a pergunta que se enfrenta em produção: **quando a saga falha no meio, qual das duas você consegue depurar?** A métrica é contagem — passos para rastrear uma saga falha, e quem precisa conhecer quem — e ela está **ainda não medido**: o artefato é `benchmark/saga-debuggability/results.json` e ele nasce na Fase 2.

### A sequência problema → solução

A espinha narrativa do repositório é deliberada, e a ordem no git é parte dela:

1. **Database per Service** dá autonomia aos serviços — **feito na Fase 0**
2. ...e **cria** o problema: consulta que cruza serviços deixa de ser um `JOIN` — **demonstrado na Fase 0, com o banco recusando, e medido na Fase 1**: `benchmark/patient-history/results.json` grava a recusa, a leitura rasgada, as requisições, os bytes e os serviços que precisam estar de pé
3. **CQRS** resolve: um modelo de leitura para o histórico completo do paciente, alimentado por eventos — **Fase 4**

Demonstrar o problema que a própria decisão criou, e então resolvê-lo, convence
mais que apresentar CQRS como escolha avulsa. O fan-out **não** é apagado quando
o modelo de leitura chegar: as duas estratégias ficam lado a lado no mesmo
artefato, para sempre.

### Persistência: a distinção lógico × físico

<!-- traceability:persistence.logical-separation --> Bases **logicamente** separadas, uma por serviço; **fisicamente**, uma instância Postgres com schemas separados. É **convenção** de arquitetura apoiada no material da disciplina: *"saber diferenciar a visão lógica da visão física é importante na arquitetura de microsserviços para evitar complexidade acidental na infraestrutura de dados."*

E a separação não é confiança no desenvolvedor: `ehr_app` não tem `USAGE` no
schema `pharmacy`, não há concessão cruzada nenhuma, e cada migration é
aplicada pelo role dono do schema que ela toca — nunca por superusuário.

**O preço desta decisão, que um leitor atento nota e que esconder custaria mais
do que render:** uma instância é um **domínio de falha compartilhado**. O banco
cair derruba os três serviços, o que enfraquece o condutor "confiabilidade"
deste mesmo README. A separação física fica **modelada** no passo 6 do
documento de arquitetura, com o gatilho nominal que a justificaria — escala
independente, RPO/RTO diferentes por serviço, exigência regulatória de
residência de dados ou contenção medida em nível de instância.

## Estrutura

Monorepo com **Yarn 4 Workspaces**. A escolha é deliberada: monorepos são
conteúdo do Módulo 1 (Unidade 3), e o Yarn Workspaces é uma das duas
ferramentas citadas nominalmente ali.

Os dois ganhos que a disciplina atribui ao monorepo ficam **verificáveis**, não
afirmados:

1. **Alterar um contrato compartilhado e os consumidores no mesmo commit.**
   <!-- monorepo:contract-change --> `8d572f40c925af06ae9eee59187114658f280c0c`
   é o commit: ele acrescenta `already_applied` ao `pharmacy.proto` e muda o
   servidor da Farmácia e o cliente do Prontuário junto. O campo é obrigatório
   no tipo de fio, então acrescentá-lo **quebrou o build** no consumidor que
   ainda não tinha sido atualizado —
   `TS2741: Property 'already_applied' is missing` —, e o `yarn build` é um
   `tsc --noEmit` só, na raiz, cruzando o contrato e os dois lados numa
   execução. `scripts/monorepo-gains.spec.ts` confere a citação contra a
   história do git: o commit existe e tocou os três arquivos.
2. **Versão uniforme de dependências de terceiros.**
   `yarn check:dependency-versions` varre todo `package.json` do workspace e
   falha se a mesma dependência aparecer em duas faixas. Tem lista de exceções
   explícita — e **exceção que não suprime nada também é falha**, para a lista
   não virar o lugar onde se põe o que incomoda. A fixture negativa que o faz
   ficar vermelho está em `scripts/fixtures/dependency-versions/`.

```
apps/ehr/               → prontuário: REST, prescrição em forma DDD, caminho para a frente
apps/pharmacy/          → farmácia: estoque, reserva, dispensação, servidor gRPC
packages/contracts/     → .proto de prescrição e os eventos do caminho feliz
packages/domain/        → agregado Prescription, portado do clean-vs-ddd
packages/messaging/     → outbox, inbox, sessão de broker, relógio injetado
packages/persistence/   → migrations, roles, runner que aplica como cada role
benchmark/              → o custo da autonomia de dados, medido e versionado
e2e/                    → os dois serviços exercitados de fora, em processos separados
scripts/                → guardas: dependência uniforme, rastreabilidade, prosa, origem, cobertura do compilador
docs/arquitetura/       → o documento em 13 passos, um arquivo por passo
frontend/               → ainda não existe
```

**As regras de dependência são configuração, não acordo.** Sete regras em
`.dependency-cruiser.js`, cada uma com uma fixture negativa sobre a qual ela
**tem** de disparar. Três nasceram nesta fase, porque antes dela não havia o
que proibir: um serviço não importa o outro (a comunicação atravessa gRPC e
broker, nunca import), a mensageria não conhece o domínio, e nenhum serviço
importa o benchmark — que reinicia o banco.

<!-- traceability:domain.prescription --> O `packages/domain/` é **portado**, não reescrito: cada arquivo carrega um cabeçalho `// origem: clean-vs-ddd@<sha> ...` e `scripts/check-domain-origin.ts` compara o conteúdo, byte a byte, com o arquivo do irmão no SHA pinado. Escrever código novo dentro de `packages/domain/src` deixa o guarda vermelho — é o que faz "o modelo produzido lá roda aqui" (§6.1) significar alguma coisa.

## Documento de arquitetura

Este é o repositório que carrega o artefato completo: o **documento de arquitetura em 13 passos** do Capítulo 12 do livro da disciplina.

**Ele é escrito durante, não no fim.** Os passos 1 a 4 são *entrada* — são as
decisões que o código obedece — e por isso estão prontos agora. Os passos 5 a 10
descrevem componentes e são escritos na fase que constrói aquilo que eles
descrevem; escritos no fim, seriam reconstrução, e reconstrução é como diagrama
e sistema começam a divergir. Os passos 11 a 13 só fazem sentido com o sistema
inteiro à vista.

Situação por passo: [`docs/arquitetura/index.md`](docs/arquitetura/index.md).

## Como rodar

Pré-requisitos: Node 24, Docker, e **Yarn 4 pelo Corepack** — `corepack enable`.
**Nunca `npm install`, nunca `npx`**; o CI falha se um `package-lock.json`
aparecer no diff.

```bash
yarn install --immutable
docker compose up -d --build --wait   # quatro containers, as imagens por digest
yarn db:migrate                       # idempotente; roda de novo sem reaplicar nada
yarn test                             # inclui os testes contra o banco e o broker de verdade
yarn build                            # tsc --noEmit sobre todos os workspaces
yarn evidence:denied-join             # a evidência do problema, impressa
yarn benchmark:patient-history        # a evidência do problema, medida e versionada
```

**As portas dos serviços não são publicadas ao host no perfil padrão**, e isso é
parte da demonstração: "o gateway é a única entrada" (§7.5) vira um comando que
falha.

```
$ docker compose ps --format "table {{.Service}}	{{.Status}}	{{.Ports}}"
SERVICE    STATUS                    PORTS
ehr        Up 6 seconds (healthy)
pharmacy   Up 6 seconds (healthy)
postgres   Up 36 seconds (healthy)   0.0.0.0:45432->5432/tcp
rabbitmq   Up 35 seconds (healthy)   0.0.0.0:45672->5672/tcp

$ curl -s --max-time 5 http://localhost:4010/health
curl exit=7                       # Failed to connect to host

$ docker compose exec -T ehr node -e "fetch('http://ehr:4010/health').then(r=>r.text()).then(console.log)"
{"service":"ehr","status":"up"}   # de DENTRO da rede, ele responde
```

Para alcançá-los do host — `yarn demo:prescription` precisa disso — há a
sobreposição de desenvolvimento, que muda **uma** coisa:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build --wait
yarn demo:prescription
```

Ela é uma sobreposição e não um perfil porque um perfil do Compose seleciona
**serviço**, não mapeamento de porta: fazer com perfil exigiria declarar `ehr`
duas vezes, e as duas subiriam contra o mesmo banco.

> **`yarn benchmark:patient-history` REINICIA O BANCO.** Cada fase da medição
> devolve o Postgres ao estado em que as migrations o deixaram, sequências
> incluídas, e esvazia a fila do Prontuário — é o que torna duas execuções
> idênticas. Ele sobe a sua própria cópia dos dois serviços, em portas próprias,
> e usa um prefixo de fila próprio para não disputar mensagens com a instância
> do compose.

Os testes de persistência **falham** se o Postgres não estiver de pé — eles não
se desligam sozinhos. Um teste de integração que vira `skip` quando a
infraestrutura falta é como uma suíte fica verde com o servidor quebrado.

**As credenciais em `env/credentials.env` são versionadas de propósito.** São
fixtures de uma plataforma de dados sintéticos; não há vault, não há rotação,
não há segredo por ambiente, e isso está declarado aqui em vez de parecer um
descuido.

## Origem acadêmica

- Módulo 2 — **Unidade 3**, exercício de integração hospitalar (cenário base deste repositório)
- Módulo 2 — **Unidade 4**, microsserviços, governança descentralizada, SAGA, CQRS, resiliência
- Módulo 2 — **Capítulo 12** do livro, documentação de arquiteturas
- Módulo 1 — **Unidade 3**, micro frontends e monorepos

## Relação com os outros repositórios

Este é o repositório de aplicação. Ele **consome as decisões** tomadas nos três labs:

- [`api-styles-lab`](https://github.com/lu-fragoso/api-styles-lab) → justifica o estilo de API de cada fluxo. As três citações estão na tabela acima, com o SHA pinado e conferidas contra a fonte pelo CI.
- [`clean-vs-ddd`](https://github.com/lu-fragoso/clean-vs-ddd) → é a origem do agregado `Prescription`, portado com verificação de deriva.
- <!-- traceability:frontend.integration-form --> A forma de integração do front-end será escolhida **por critério deste contexto** — o shell precisa hospedar React e Vue, o deploy de um MFE não pode exigir rebuild do shell, e a equipe é uma só. O lab correspondente tem três dos seis artefatos construídos e nenhum ADR, e o plano dele declara que o ADR vai delimitar contexto em vez de eleger um. Não há forma eleita para citar, e este README não finge que há.

## Marcos

Sistema distribuído tem apetite infinito, e inacabado vale menos que um lab
pequeno e fechado. Cada marco abaixo é **entregável sozinho**.

| Marco | Entrega | Estado |
|---|---|---|
| **1 · Fundação** | Monorepo, persistência com roles imposta, contratos do núcleo, documento passos 1–4, CI | **Entregue — tag `m1`** |
| **2 · Núcleo transacional** | EHR + Farmácia + SAGA nas duas variantes | **Parcial — os dois serviços e o caminho feliz existem; a SAGA não.** Sem tag: a Fase 1 não fecha marco |
| **3 · Integração** | Laboratório + os 4 estilos aplicados + Gateway com autenticação | Não iniciado |
| **4 · Leitura e apresentação** | CQRS + micro frontends + trilha de auditoria de leitura | Não iniciado |
| **5 · Documento completo** | Passos 11–13 e fechamento | Não iniciado |

### Detalhamento do Marco 1

- [x] **M1** — Documento de arquitetura, passos 1 a 4 (negócio, condutores, estilo, plataforma)
- [x] **M1** — Workspace Yarn 4 com guarda de versão uniforme de dependência e fixture negativa
- [x] **M1** — Um schema e um role por serviço, sem concessão cruzada, com o `JOIN` negado pelo banco
- [x] **M1** — Trilha de auditoria append-only imposta por `REVOKE`, com dono separado dos serviços
- [x] **M1** — Contratos do núcleo transacional: `.proto` de prescrição e os quatro eventos do caminho feliz
- [x] **M1** — Agregado `Prescription` portado do `clean-vs-ddd` com verificação de deriva
- [x] **M1** — Rastreabilidade mecanizada entre repositórios e guarda de prosa com âncoras
- [x] **M1** — `docker-compose.yml` com Postgres e RabbitMQ pinados por digest
- [x] **M2** — EHR e Farmácia, cada um com sua base lógica, em processos separados
- [x] **M2** — Outbox transacional, inbox com deduplicação e o caminho feliz ponta a ponta
- [x] **M2** — O artefato do problema da §7.3, commitado três fases antes da solução
- [ ] **M2** — SAGA de prescrição em coreografia e em orquestração, com a matriz de compensação
- [ ] **M3** — Laboratório, os 4 estilos aplicados, Gateway com OAuth 2.0 / JWT
- [ ] **M4** — CQRS, RBAC por recurso, trilha de auditoria de leitura, micro frontends
- [ ] **M5** — Documento de arquitetura passos 11 a 13

## Decisões adiadas, e o que isso custa agora

Adiar conscientemente é o *last responsible moment*; adiar e esquecer é dívida.
Este registro é a diferença, e ele **reverte status** quando a entrega para
antes da fase que o resolveria.

| Item | Estado hoje |
|---|---|
| **Autenticação e autorização** | **Em aberto.** Foi adiada do `api-styles-lab` **e** do `micro-frontends-4-ways` para cá, e aqui ela é da Fase 3. Enquanto esta fase não existir, **autenticação não existe em lugar nenhum do portfólio** |
| **Estado compartilhado entre micro frontends** | **Em aberto.** É o item que a §5.7 do lab irmão adiou para cá; chega na Fase 5 |
| Latência medida neste repositório | Em aberto. É o único caminho para a palavra "latência" entrar numa justificativa daqui |
| **DLQ para mensagem envenenada** | **Em aberto, e é um buraco visível.** Um handler que recusa a mensagem a devolve à fila, e uma que ele nunca consiga processar volta para sempre. O destino honesto é uma dead-letter exchange, que é da Fase 2 — e foi por causa dela que o plano escolheu RabbitMQ |
| **Agendador que aciona o relay** | Em aberto. O `pump` é chamado, nunca agendado. Em produção viria de um agendador ou de um consumidor permanente; aqui não há daemon, e um temporizador no container faria a saída colada acima depender de relógio |
| Separação física dos bancos | Modelada no passo 6, com gatilho nomeado. Construída: não |
| Serviço de Agendamento | Extensão futura. Nada neste repositório depende dele |
| mTLS com certificado por serviço | Modelado no passo 9 |
| LGPD além da trilha de auditoria | **Fora, e declarado.** Ver abaixo |

**Sobre LGPD, com estas palavras:** a trilha de auditoria de acesso é **um dos
controles que a LGPD exige**. Este repositório não é, não será e não alega ser
*conforme à LGPD*: consentimento, direitos do titular, retenção, anonimização e
resposta a incidente não existem aqui.

## Explicitamente fora de escopo

Não é um EHR de verdade. Sem Kubernetes — `docker compose` basta, e k8s seria um segundo projeto. Sem lógica clínica além do que a demonstração exige. Sem capricho de UI: o front existe para provar integração, não design. Sem teste de carga, sem partição de rede, sem service mesh, sem tracing distribuído com ferramenta externa.

## Stack

TypeScript 7 · PostgreSQL 17.12 · RabbitMQ 4.4.2 · Kysely · gRPC (`@grpc/grpc-js`) · `amqplib` · Yarn 4 Workspaces · Vitest · Docker Compose — e, a partir das próximas fases, GraphQL · WebSocket · Keycloak · React · Vue.

**Sobre o NestJS, e esta é uma correção em relação ao que este README dizia
antes.** Ele estava listado na stack desde antes do primeiro commit de código e
**não é usado**. A borda HTTP é `node:http`, e a decisão está escrita por
extenso no [passo 5](docs/arquitetura/05-visualizacao-logica.md): são seis rotas
somadas entre os dois serviços, o repositório roda TypeScript 7 sem passo de
build (e a regra do projeto é resolver sem o pacote, nunca rebaixar o
TypeScript), e o benchmark da §7.3 conta bytes de resposta. O custo — roteamento
e tratamento de erro escritos à mão — está declarado, e a revisão natural é a
Fase 3, quando o gateway trouxer autenticação, RBAC e circuit breaker.
