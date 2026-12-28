# Hospital Integration Platform

> Integração entre sistemas hospitalares autônomos, cada fluxo usando o estilo de API que ele realmente pede.
> **Status: Fase 0 — Fundação.** O monorepo sobe, o banco impõe a separação por serviço, o CI já guarda o que há para guardar e os quatro primeiros passos do documento de arquitetura estão escritos. **Nenhum serviço de aplicação existe ainda** — não há EHR, não há Farmácia, não há SAGA, não há CQRS e não há front-end. Ver [o que existe e o que não existe](#o-que-existe-neste-commit).
> **Dados sintéticos.** Nenhum dado real de paciente é usado, armazenado ou processado neste projeto.

## O que este repositório mostra hoje, em um comando

A espinha narrativa deste repositório começa por um **problema**, não por uma
solução. O problema é o preço da autonomia de dados, e ele é executável desde a
primeira fase:

```bash
docker compose up -d        # Postgres e RabbitMQ, pinados por digest
yarn db:migrate             # uma conexão por migration, como o role que ela declara
yarn evidence:denied-join
```

Saída real, colada de uma execução:

```
Connected identity (this is asserted by the suite, not just printed here):
  {"current_user":"ehr_app","session_user":"ehr_app","is_superuser":false}

$ SELECT id, medication_id FROM ehr.prescriptions  -- its own schema
  OK   [{"id":"PRE-00001","medication_id":"MED-00001"},{"id":"PRE-00002","medication_id":"MED-00002"}]

$ SELECT * FROM pharmacy.stock_items  -- another service
  DENIED  SQLSTATE 42501 — permission denied for schema pharmacy

$ JOIN ehr.prescriptions x pharmacy.stock_items  -- the query nobody can run
  DENIED  SQLSTATE 42501 — permission denied for schema pharmacy

$ UPDATE audit.access_log SET decision = 'deny'  -- append-only
  DENIED  SQLSTATE 42501 — permission denied for table access_log

--- and the control, which is what makes the denials mean something ---

$ the very same JOIN, as a role that may cross both schemas
  OK   [{"prescription_id":"PRE-00001","prescribed":2,"in_stock":40},{"prescription_id":"PRE-00002","prescribed":1,"in_stock":25}]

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
| Documento de arquitetura, passos 1 a 4 | **Construído** |
| `docker compose up` com Postgres e RabbitMQ pinados por digest | **Construído** |
| EHR, Farmácia, Laboratório, Gateway | Ainda não implementado |
| SAGA, compensação, outbox/inbox, DLQ | Ainda não implementado |
| CQRS e modelo de leitura | Ainda não implementado |
| Autenticação, RBAC, TLS, auditoria de leitura | Ainda não implementado |
| Micro frontends | Ainda não implementado |
| Medição de latência própria | Ainda não implementado |

## Requisitos arquiteturais

Elicitados como **condutores arquiteturais**, no vocabulário da disciplina, e
detalhados com cenário de qualidade e resposta arquitetural em
[`docs/arquitetura/02-condutores-arquiteturais.md`](docs/arquitetura/02-condutores-arquiteturais.md):

- **Segurança** — autenticação e autorização robustas, OAuth 2.0, criptografia em trânsito, validação rigorosa de entrada, auditoria contínua
- **Interoperabilidade** — sistemas heterogêneos, com novos sistemas previstos
- **Confiabilidade** — resultado de exame não pode se perder
- **Extensibilidade** — adicionar um novo sistema não pode exigir reescrever os existentes

## Padrões aplicados

Nenhum deles está construído neste commit. A tabela diz o que cada um vai
resolver e em que fase ele chega — não o que o repositório já faz.

| Padrão | Onde | Para quê | Fase |
|---|---|---|---|
| **SAGA** | Prescrição → estoque → dispensação | Consistência eventual sem transação distribuída; compensação quando o estoque falha | 2 |
| **CQRS** | Consultas sobre o histórico do paciente | Separar leitura pesada da escrita transacional | 4 |
| **API Gateway** | Entrada única | Autenticação antes de rotear para os serviços | 3 |
| **Database per Service** | Todos | Autonomia de dados; bases logicamente separadas | **0 — a fronteira já existe** |
| **Circuit Breaker** | Chamadas entre serviços | Impedir que um sistema lento derrube a cadeia | 3 |

As duas variantes de SAGA — **coreografia** e **orquestração** — serão implementadas e comparadas, não apenas citadas. Há uma eficiência deliberada nisso: coreografia é o padrão **Broker** e orquestração é o padrão **Mediator**, do Capítulo 6 do livro da disciplina. Uma implementação demonstra dois conteúdos da ementa.

<!-- traceability:saga.variant-comparison --> A comparação entre elas não é sobre elegância. É a pergunta que se enfrenta em produção: **quando a saga falha no meio, qual das duas você consegue depurar?** A métrica é contagem — passos para rastrear uma saga falha, e quem precisa conhecer quem — e ela está **ainda não medido**: o artefato é `benchmark/saga-debuggability/results.json` e ele nasce na Fase 2.

### A sequência problema → solução

A espinha narrativa do repositório é deliberada, e a ordem no git é parte dela:

1. **Database per Service** dá autonomia aos serviços — **feito na Fase 0**
2. ...e **cria** o problema: consulta que cruza serviços deixa de ser um `JOIN` — **demonstrado na Fase 0, com o banco recusando**; o artefato versionado que o captura num JSON chega na Fase 1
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

1. **Alterar um contrato compartilhado e os consumidores no mesmo commit.** O
   `yarn build` é um único `tsc --noEmit` sobre todos os workspaces: um
   consumidor esquecido quebra o build. A prova com um commit real chega quando
   houver três consumidores, na Fase 1.
2. **Versão uniforme de dependências de terceiros.**
   `yarn check:dependency-versions` varre todo `package.json` do workspace e
   falha se a mesma dependência aparecer em duas faixas. Tem lista de exceções
   explícita — e **exceção que não suprime nada também é falha**, para a lista
   não virar o lugar onde se põe o que incomoda. A fixture negativa que o faz
   ficar vermelho está em `scripts/fixtures/dependency-versions/`.

```
packages/contracts/     → .proto de prescrição e os eventos do caminho feliz
packages/domain/        → agregado Prescription, portado do clean-vs-ddd
packages/persistence/   → migrations, roles, runner que aplica como cada role
scripts/                → guardas: dependência uniforme, rastreabilidade, prosa, origem do domínio
docs/arquitetura/       → o documento em 13 passos, um arquivo por passo
apps/ frontend/         → ainda não existem
```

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
docker compose up -d           # Postgres 17.12 e RabbitMQ 4.4.2, por digest
yarn db:migrate                # idempotente; roda de novo sem reaplicar nada
yarn test                      # inclui os testes contra o banco de verdade
yarn build                     # tsc --noEmit sobre todos os workspaces
yarn evidence:denied-join      # a evidência do problema, impressa
```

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
| **2 · Núcleo transacional** | EHR + Farmácia + SAGA nas duas variantes | Não iniciado |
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
- [ ] **M2** — EHR e Farmácia, cada um com sua base lógica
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

TypeScript · NestJS · PostgreSQL 17 · RabbitMQ 4 · Yarn 4 Workspaces · Vitest · Docker Compose — e, a partir das próximas fases, gRPC · GraphQL · WebSocket · REST · Keycloak · React · Vue
