# Passo 5 — Visualização lógica

> **REESCRITO E FECHADO NA FASE 2.** Um terceiro processo entrou —
> `apps/orchestrator`, o mediador — e um pacote novo, `packages/saga`, carrega
> os sete passos e as duas fiações deles. Os dois estão descritos abaixo, na
> seção "O que a Fase 2 acrescentou". O passo reabre de novo na Fase 4, com o
> modelo de leitura.

**Situação: pronto — reabre na Fase 4.** O que está descrito aqui são os
componentes que **existem neste commit** e como eles se ligam. O modelo de
leitura do CQRS acrescenta um componente e um caminho novos, e quando ele
chegar este passo é reaberto.

---

## Os componentes, e o que cada um é dono

| Componente | Forma interna | É dono de | Fala por |
|---|---|---|---|
| `apps/ehr` | **DDD** — agregado, objetos de valor, serviço de domínio | schema `ehr` como `ehr_app` | REST (4010) e cliente gRPC |
| `apps/pharmacy` | Camadas finas | schema `pharmacy` como `pharmacy_app` | REST (4020, leitura) e servidor gRPC (4021, comando) |
| `packages/contracts` | — | o `.proto`, o envelope e os quatro eventos | é importado pelos dois |
| `packages/domain` | — | o agregado `Prescription`, **portado** | é importado pelo `ehr` |
| `packages/messaging` | — | outbox, inbox, sessão de broker, relógio injetado | é importado pelos dois |
| `packages/persistence` | — | migrations, roles, conexão com identidade conferida | é importado pelos dois |

**A assimetria entre `ehr` e `pharmacy` é a decisão D1 aplicada.** O prontuário
é o caso que a §6.1 descreve: regras densas, linguagem ubíqua, invariante na
fronteira do agregado. Estoque e reserva são regras rasas, e um agregado rico
ali seria cerimônia. Essa assimetria **é** a conclusão esperada do ADR do
`clean-vs-ddd` — "delimitar em que contexto cada abordagem compensa" — aplicada
em vez de citada.

**`laboratory` e `gateway` não existem neste commit.** O primeiro é da Fase 3 e
o segundo também. Nenhum deles aparece em `docker-compose.yml`, e é por isso que
o guarda que cruza nomes de serviço com o compose ainda não existe: ele cruzaria
uma lista de dois com uma lista de dois, e não haveria o que descobrir.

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

1. A superfície REST desta fase é de **seis rotas somadas** entre os dois
   serviços, nenhuma com injeção de dependência não trivial. Um contêiner de DI
   para seis handlers é cerimônia.
2. O repositório roda TypeScript **sem passo de build**, pelo require-hook do
   swc, sobre TypeScript 7.1.2. A regra herdada do `api-styles-lab` é "resolver
   sem o pacote, nunca rebaixar o TypeScript"; trazer um framework que carrega o
   próprio par de versões para a borda seria assumir esse risco numa fase cujo
   entregável é outro.
3. O benchmark da §7.3 **conta bytes de resposta**. Contar o que o servidor
   escreveu, e só isso, é mais fácil de defender quando o servidor é o
   `node:http` do runtime.

**O custo:** roteamento, leitura de corpo e tradução de erro são escritos à mão,
em `packages/messaging/src/http.ts`. A revisão natural é a **Fase 3**, quando o
gateway trouxer autenticação, RBAC e circuit breaker — aí o argumento do
framework passa a ter conteúdo.

---

## O que este passo não descreve

- **O laboratório, o gateway e os micro frontends.** Fases 3 e 5.
- **A topologia física** — quem roda em qual nó. É o passo 6, Fase 3.
- **A segurança** — autenticação, RBAC, TLS, auditoria de leitura. Passo 9,
  Fase 3. Hoje não há autenticação em lugar nenhum, e o README diz isso.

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
