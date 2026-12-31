# Passo 5 — Visualização lógica

> **REABERTO E FECHADO NA FASE 4.** A Fase 2 trouxe `apps/orchestrator` e
> `packages/saga`; a Fase 3 trouxe `apps/laboratory`, com três superfícies em
> vez de uma; a Fase 4 trouxe `apps/readmodel`, que é um componente lógico de
> tipo novo — o primeiro que **só lê**. Os três acréscimos estão descritos
> abaixo, cada um na sua seção.

**Situação: pronto.** O que está descrito aqui são os componentes que
**existem neste commit** e como eles se ligam. A Fase 5 traz a camada de
apresentação, que é o passo 8 e não este.

---

## Os componentes, e o que cada um é dono

| Componente | Forma interna | É dono de | Fala por |
|---|---|---|---|
| `apps/ehr` | **DDD** — agregado, objetos de valor, serviço de domínio | schema `ehr` como `ehr_app` | REST (4010) e cliente gRPC |
| `apps/pharmacy` | Camadas finas | schema `pharmacy` como `pharmacy_app` | REST (4020, leitura) e servidor gRPC (4021, comando) |
| `apps/laboratory` | Camadas finas | schema `laboratory` como `laboratory_app` | REST (4030), **GraphQL (4032)** e **WebSocket (4033)** |
| `apps/orchestrator` | Sem domínio | schema `saga` como `saga_app` | REST (4040) |
| `packages/contracts` | — | o `.proto`, o **SDL do GraphQL**, o envelope, os onze eventos e as mensagens do socket | é importado por todos |
| `packages/domain` | — | o agregado `Prescription`, **portado** | é importado pelo `ehr` |
| `packages/messaging` | — | outbox, inbox, sessão de broker, servidor JSON, relógio injetado | é importado por todos |
| `packages/persistence` | — | migrations, roles, conexão com identidade conferida | é importado por todos |
| `apps/gateway` | Sem domínio | **nada** — ele tem decisão, não dado | REST, GraphQL e WebSocket (4000), gRPC (4001) |
| `apps/readmodel` | Sem domínio | schema `readmodel` como `readmodel_app` | REST (4050), e consome do broker |
| `packages/security` | — | a política, a validação de token, a trilha, o material TLS | é importado pelo gateway e pelos serviços |

**A assimetria entre `ehr` e `pharmacy` é a decisão D1 aplicada.** O prontuário
é o caso que a §6.1 descreve: regras densas, linguagem ubíqua, invariante na
fronteira do agregado. Estoque e reserva são regras rasas, e um agregado rico
ali seria cerimônia. Essa assimetria **é** a conclusão esperada do ADR do
`clean-vs-ddd` — "delimitar em que contexto cada abordagem compensa" — aplicada
em vez de citada.

**O `laboratory` tem camadas finas pela mesma razão da Farmácia.** Exame,
painel e laudo são regras rasas: um laudo é emitido uma vez, mede exatamente os
analitos do painel, e não há invariante que atravesse agregados. O que o
Laboratório tem de denso é a FORMA DO DADO — exame → painel → analitos, exame →
laudo → medições —, e forma de dado é problema de leitura, não de domínio. É
por isso que o GraphQL dele existe e é por isso que ele nasce com DataLoader.

**O `gateway` existe desde a Fase 3b**, e a linha dele na tabela diz a coisa
mais importante sobre ele: ele não é dono de schema nenhum. `gateway_app` tem
`USAGE` em `audit` e em mais nada — nem mesmo em `readmodel`. O preço disso
está no passo 9 e no ADR-005.

**O `readmodel` é o componente de tipo novo, e a linha dele também diz o que
importa:** ele é dono de um schema que nenhum serviço alcança, e ele não alcança
o schema de nenhum serviço. Tudo o que ele sabe chegou pelo broker.

---

## As três travessias de fronteira, e por que são três e não uma

```
                   REST 4010                      gRPC 4021
   cliente  ─────────────────▶  apps/ehr  ───────────────────▶  apps/pharmacy
                                   │                                  │
                                   │ outbox (mesma transação)         │ outbox
                                   ▼                                  ▼
                            ╔═══════════════════════════════════════════════╗
                            ║  RabbitMQ — exchange `hospital.events`, topic ║
                            ╚═══════════════════════════════════════════════╝
                                   │
                                   │ fila `ehr.prescription-flow`
                                   ▼
                               apps/ehr  (inbox com deduplicação)

   schema ehr  ◀── ehr_app                pharmacy_app ──▶ schema pharmacy
            (e NENHUM dos dois alcança o schema do outro — 42501)
```

**1. REST, do cliente para o Prontuário.** Cadastro de paciente e emissão de
prescrição. É **convenção**, registrada como tal em `docs/traceability.json`:
recurso identificável por URL, CRUD puro, previsibilidade para quem integrar
depois. Nenhuma medição sustenta esta linha, e o guarda de rastreabilidade
recusa qualquer menção a medição nela.

**2. gRPC, do Prontuário para a Farmácia.** `ReserveStock` e
`ConfirmDispensation` são **comandos**, não recursos. A justificativa é contrato
forte, geração de stub e payload binário menor — e a palavra "latência" é
proibida nessa linha por um campo do `traceability.json`, porque a medição de
latência do repositório irmão **contradiz** uma justificativa de velocidade.

**3. Broker, de qualquer serviço para quem assinar.** Os quatro eventos do
núcleo transacional. Dois deles — `stock.reserved` e `prescription.fulfilled` —
**não têm assinante neste commit**. Publicar numa routing key sem binding é
confirmado pelo broker e descartado, e é o comportamento correto de um
publicador que não conhece os seus assinantes. Declarar uma fila sem consumidor
para disfarçar isso seria uma promessa; o assinante deles é o modelo de leitura
da Fase 4.

---

## O caminho para a frente, passo a passo

```
POST /prescriptions          ehr      1 transação: prescription(pending) + outbox(prescription.created)
                                      responde 201 PENDING — não espera a Farmácia
pump                         ehr      relay publica prescription.created
pump                         ehr      inbox do fluxo consome e emite os DOIS comandos gRPC
  ReserveStock               pharmacy 1 transação: inbox + reservation(held) + estoque prometido + outbox(stock.reserved)
  ConfirmDispensation        pharmacy 1 transação: inbox + dispensation + estoque retirado + outbox(dispensation.confirmed)
pump                         pharmacy relay publica os dois eventos
pump                         ehr      inbox consome dispensation.confirmed:
                                      1 transação: inbox + prescription(fulfilled) + outbox(prescription.fulfilled)
pump                         ehr      relay publica prescription.fulfilled
```

**ISTO NÃO É UMA SAGA.** Nada compensa, não existe log de saga, não há injeção
de falha, e a sequência mora dentro do Prontuário. A Fase 2 é quem move a
sequência para `packages/saga` — precisamente para que a orquestração não
pertença a nenhum dos serviços, e a comparação com a coreografia não fique
viciada por acidente de localização.

**O buraco que fica à vista:** se `ConfirmDispensation` falhasse depois de
`ReserveStock` ter funcionado, a reserva ficaria `held` para sempre e a
prescrição ficaria `pending`. Isso é exercido por teste —
`e2e/prescription-flow.spec.ts` constrói o estado e assere que o sistema
inteiro, bombeado até se assentar, não o desfaz.

---

## O que move as mensagens: uma chamada, nunca um temporizador

`POST /internal/messaging/pump` publica o que está pendente no outbox e drena o
que chegou nas filas, e o laço para **por exaustão**. Não existe `setInterval`,
não existe `sleep` e não existe temporizador em lugar nenhum do repositório.

A razão não é purismo de teste. É que **um caminho só** impede o que o CI
exercita de divergir do que um desenvolvedor roda: a saída colada no README é
produzida pelo mesmo código que a suíte usa. O custo está declarado — não há
daemon, e um sistema de produção precisaria de um agendador ou de um consumidor
permanente, que não são desta fase.

---

## A borda HTTP é `node:http`, e o NestJS não está aqui

A stack do README lista NestJS desde antes do primeiro commit de código. Ele
**não é usado nesta fase**, e a decisão está declarada aqui em vez de o leitor
descobrir pela ausência:

1. A superfície REST é de **onze rotas somadas** entre os três serviços,
   nenhuma com injeção de dependência não trivial. Um contêiner de DI para onze
   handlers é cerimônia.
2. O repositório roda TypeScript **sem passo de build**, pelo require-hook do
   swc, sobre TypeScript 7.1.2. A regra herdada do `api-styles-lab` é "resolver
   sem o pacote, nunca rebaixar o TypeScript"; trazer um framework que carrega o
   próprio par de versões para a borda seria assumir esse risco numa fase cujo
   entregável é outro.
3. O benchmark da §7.3 **conta bytes de resposta**. Contar o que o servidor
   escreveu, e só isso, é mais fácil de defender quando o servidor é o
   `node:http` do runtime.

**O custo:** roteamento, leitura de corpo e tradução de erro são escritos à mão,
em `packages/messaging/src/http.ts`. A revisão natural é o **gateway**, que
ainda não existe: é lá que autenticação, RBAC, auditoria e circuit breaker dão
conteúdo ao argumento do framework.

**O GraphQL da Fase 3 não mudou essa decisão, e a escolha ali é a mesma.** O
`@apollo/server` entra como MOTOR — parse, validação contra o SDL, pipeline de
execução, formatação de erro — e o transporte continua sendo `node:http`, pela
API `executeHTTPGraphQLRequest` que o próprio Apollo documenta para quem traz o
próprio servidor. Isso mantém um servidor HTTP só no repositório,
`content-length` explícito (o benchmark da §7.3 conta bytes) e desligamento sem
período de graça.

---

## O que este passo não descreve

- **O gateway e os micro frontends.** Fases 3 (a metade que falta) e 5.
- **A topologia física** — quem roda em qual nó. É o passo 6, e ele chega com o
  gateway.
- **A segurança** — autenticação, RBAC, TLS, auditoria de leitura. Passo 9.
  Hoje não há autenticação em lugar nenhum, e o README diz isso.

---

## O que a Fase 2 acrescentou

**Um terceiro processo: `apps/orchestrator`.** Ele é o mediador, e é o único
componente do sistema que conhece a ordem dos quatro passos e o mapa das três
compensações. Ele é um PROCESSO e não uma pasta dentro de um serviço: se
morasse no Prontuário, o Prontuário seria o orquestrador por acidente de
localização, e a comparação da §7.2 ficaria viciada antes de começar. Ele
conecta ao banco como `saga_app`, no schema `saga`, e alcança o Prontuário por
REST e a Farmácia por gRPC — as mesmas fronteiras que qualquer outro cliente
atravessaria.

**Um pacote novo: `packages/saga`.** Ele carrega:

- `steps/` — os sete passos como unidades nomeadas, cada uma declarando quem a
  executa e se ela faz ou desfaz. Os objetos são os MESMOS nas duas variantes;
  a asserção que impede a duplicação é de identidade referencial, porque duas
  cópias com o mesmo conteúdo passariam numa comparação de igualdade e seriam
  exatamente a diferença que a medição mediria por engano;
- `ports.ts` — o que um passo chama sem saber por onde. O mediador monta portas
  remotas; cada serviço coreografado monta a sua local e **recusa** a do outro;
- `orchestration/` — a sequência e o mediador. Nenhum serviço pode alcançar
  este diretório, e isso é imposto por uma regra de `dependency-cruiser` de
  ALCANÇABILIDADE, não por combinado;
- `choreography/` — uma tabela de reações por serviço, cada uma com pares
  `evento → passo` e nenhuma menção ao passo seguinte;
- `fault-injection/` — o injetor que atua no limite de transporte, dirigido por
  plano explícito chaveado pelo identificador da saga;
- `log/` — a leitura e a escrita do log de saga.

**O que isso muda no diagrama de componentes:** há agora quatro processos de
aplicação no compose contando o mediador, e duas fiações possíveis sobre o
mesmo conjunto de passos. A fiação escolhida é a orquestração; a outra
permanece construída porque é metade da comparação. Ver
[`docs/adr-002-orquestracao-ou-coreografia.md`](../adr-002-orquestracao-ou-coreografia.md).

---

## O que a Fase 3 acrescentou

**Um quarto processo de aplicação: `apps/laboratory`.** Ele é o terceiro
serviço de negócio e o primeiro a falar mais de dois transportes. Cada porta
responde uma pergunta diferente, e a divisão é a decisão da §7.1 aplicada:

| Porta | Superfície | Pergunta que ela responde |
|---|---|---|
| 4030 | REST | "quais exames este paciente tem" (a leitura rasa que o fan-out consome) e os dois comandos |
| 4032 | GraphQL | "me dê a visão composta deste exame" — exame, painel, analitos, laudo e medições, numa ida |
| 4033 | WebSocket | "me avise quando o resultado deste paciente ficar pronto" |

**A 4031 está na tabela de portas do plano e não é aberta.** Ela seria o gRPC do
Laboratório, e não há comando de outro serviço para ele receber nesta fase —
porta sem chamador é capacidade declarada que não existe. O gRPC do sistema é o
da Farmácia.

**Os comandos ficam só no REST, e isso é verificável.** `POST /exams` e
`POST /exams/:id/report` não existem no GraphQL: o SDL não tem `type Mutation`,
e há um teste que assere a ausência. "Superfície de API divergindo entre
transportes" é a quarta falha que este projeto já cometeu, e a forma de não
cometê-la de novo é não ter a segunda superfície.

**As duas leituras passam pelo mesmo repositório.** O REST rasgo e o GraphQL
composto leem de `LaboratoryRepository`, e isso não é economia de código: é a
precondição da matriz de conformidade que o gateway vai rodar. Dois transportes
sobre o mesmo recurso só podem ser comparados se lerem do mesmo lugar.

**Este serviço não tem outbox, nem inbox, nem fila.** Os outros dois têm porque
participam da saga de prescrição; o Laboratório não participa dela. O único
fato que ele publica — "resultado pronto" — vai para um **cliente** por
WebSocket, que é a decisão da §7.1, e não para um serviço por AMQP. Declarar um
outbox aqui seria infraestrutura sem consumidor.

**O custo disso está declarado e não fechado:** a entrega da notificação é **por
processo**. Um laudo emitido numa réplica não alcança um cliente conectado a
outra, e o gatilho para pôr o broker no meio é a segunda réplica — que a §7.10
põe fora de escopo. A janela menor, entre o commit e o empurrão, também está
declarada: quem reconectar relê o estado por `GET /exams`, e um empurrão perdido
custa uma leitura, não um dado errado.

**`exam.result.ready` NÃO está em `EVENT_TYPES`, e a ausência é verificada.**
Aquela lista é o conjunto dos fatos que atravessam o exchange entre serviços, e
é sobre ela que `benchmark/saga-debuggability/graph.ts` monta o grafo "quem
conhece quem" — exigindo um publicador por tipo e listando os que ninguém
assina. Declarar ali um evento cujo único assinante é um navegador poria no
grafo da saga uma aresta que não existe.

**O que isso muda no diagrama de componentes:** há agora quatro processos de
aplicação no compose, três deles serviços de negócio, e o Laboratório não tem
aresta para nenhum dos outros — nem por import, nem por gRPC, nem por fila. Ele
é alcançado por clientes, e o seu schema não é alcançado por ninguém.

---

## O que a Fase 4 acrescentou

**Um componente lógico de tipo novo: `apps/readmodel`.** Ele não é serviço de
negócio — não tem domínio, não recebe comando, não publica evento — e não é
infraestrutura de saga. Ele é o **lado de leitura**, e é o primeiro componente
deste sistema que só lê.

| O que ele tem | O que ele NÃO tem |
|---|---|
| Schema `readmodel`, com role próprio | Acesso a `ehr`, `pharmacy` ou `laboratory` |
| Uma fila, com sete bindings | Outbox — nada reage à saída dele |
| `GET /patients/:id/history`, atrás do gateway | Rota de escrita, em transporte nenhum |
| Um journal próprio dos fatos recebidos | Qualquer caminho de leitura que não passe pelo broker |

**A aresta nova no diagrama é de um tipo que não existia:** `broker → readmodel`.
Os outros processos se ligam por comando (gRPC, REST) ou por reação de saga; este
se liga só por *consumo de fato*, e por isso ele não tem aresta para serviço
nenhum — nem de ida, nem de volta. Derrubar os três serviços de negócio não o
derruba, e o `benchmark/patient-history/` mede exatamente isso.

**O Laboratório ganhou outbox, e isso desfez uma decisão deste passo.** A seção
da Fase 3 dizia, por extenso, que ele não tinha outbox "porque declarar um aqui
seria infraestrutura sem consumidor". Estava certo, e deixou de estar: o
consumidor nasceu. `exam.requested` e `exam.reported` atravessam o exchange
desde a Fase 4, e `exam.result.ready` **continua fora** — ele vai para um
cliente por WebSocket, e cliente não é serviço.

**O `EVENT_TYPES` foi de onze para treze**, e o grafo "quem conhece quem" da
saga **não se moveu**: o Laboratório publica e não é assinado por participante
de saga nenhum. O que mudou no `saga-debuggability` foi o NOME de um campo —
`eventsWithNoSubscriber` virou `eventsNoSagaParticipantReactsTo` —, porque o
modelo de leitura assina quatro dos fatos que aquela lista chamava de "sem
assinante". O escopo do grafo passou a estar escrito no nome dele.

**O que este passo continua não descrevendo:** a camada de apresentação. Ela é
o passo 8, e é da Fase 5.
