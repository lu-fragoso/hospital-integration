# ADR-005 — Separar leitura de escrita, e pagar por isso em eventos

**Status:** aceito · **Fase:** 4 · **Decisão sobre:** §7.3 do spec

---

## Contexto, e ele é o commit da Fase 1

Este repositório tomou uma decisão antes de ter esta: *Database per Service*.
Um schema e um role por serviço, sem concessão cruzada — e ela é imposta pelo
Postgres, não pela boa vontade de quem escreve. O ADR-003 registra o veredito e
o preço.

A conta chegou na primeira pergunta que atravessa a fronteira: **o histórico
completo de um paciente**, isto é, todas as prescrições dele com a dispensação
de cada uma, e todos os exames dele com o laudo de cada um. A consulta que
responderia isso atravessa três schemas, e o banco a **recusa** com o SQLSTATE
`42501` <!-- hi:results[patient-history].deniedJoin.sqlstate -->.

A Fase 1 publicou esse custo medido, em `benchmark/patient-history/`, e o README
daquele diretório dizia, textualmente: *"este é o custo; nada neste repositório
o resolve ainda"*. Ficou assim por três fases, de propósito —
`git log --follow benchmark/patient-history/` prova a ordem.

**Este ADR é o que resolve.**

---

## A decisão

**Um modelo de leitura em schema próprio, com role próprio, alimentado por
projeções que consomem do broker, respondendo o histórico completo de um
paciente por UMA leitura.**

Por extenso:

| Peça | O que é |
|---|---|
| Schema `readmodel` | Criado **vazio** na migration 000, na Fase 0, com dono próprio. Preenchido na migration 017 |
| Role `readmodel_app` | Dono do schema. **Não tem `USAGE` em `ehr`, `pharmacy` nem `laboratory`** — e `role-isolation.spec.ts` assere as três negações com `42501` |
| `readmodel.patient_history` | A resposta. Uma linha por entrada, com o estado que um serviço publicou e o vínculo que o outro publicou **na mesma linha** |
| `readmodel.projection_journal` | O log do lado de leitura: todo envelope recebido, na ordem de chegada |
| `readmodel.projection_state` | Até onde o journal foi aplicado. É daqui que sai metade de `eventsBehind` |
| `readmodel.inbox` | Deduplicação de reentrega, o mesmo mecanismo dos outros três schemas |
| `apps/readmodel` | O quinto processo. Consome sete tipos de evento, responde `GET /patients/:id/history` |

**A propriedade que torna isto CQRS e não uma consulta com nome bonito:** o
modelo de leitura **não alcança o schema de serviço nenhum**. Tudo o que ele
sabe chegou pelo broker. Se ele pudesse ler `ehr.prescriptions`, a projeção, o
journal e o atraso em eventos seriam cerimônia em volta de um `JOIN` que roda.

---

## As duas colunas, lado a lado

`yarn benchmark:patient-history` mede **as duas estratégias**, em toda execução.

| | fan-out | modelo de leitura |
|---|---|---|
| Requisições | `3` <!-- hi:results[patient-history].strategies.fan_out.requests --> | `1` <!-- hi:results[patient-history].strategies.read_model.requests --> |
| Rodadas | `2` <!-- hi:results[patient-history].strategies.fan_out.waves --> | `1` <!-- hi:results[patient-history].strategies.read_model.waves --> |
| Serviços que precisam estar de pé | `3` <!-- hi:results[patient-history].strategies.fan_out.servicesThatMustBeUp --> | `1` <!-- hi:results[patient-history].strategies.read_model.servicesThatMustBeUp --> |
| Leituras no banco para responder | não medido | `1` <!-- hi:results[patient-history].strategies.read_model.readsToAnswer --> |
| Eventos de atraso logo após a escrita | 0 | `3` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.eventsBehind --> |

**A última linha é o preço, e ela está na mesma tabela de propósito.** Uma
comparação que publicasse só as quatro primeiras seria propaganda.

**Os bytes não estão aqui, e a ausência é decisão.** O fan-out carrega tudo o
que os três serviços devolvem — itens de prescrição, posologia, painel — e o
modelo de leitura carrega exatamente a resposta. A diferença entre os dois
números é de *payload*, não de estratégia, e publicá-la como economia repetiria
o erro de prosa que o repositório irmão já cometeu duas vezes. O artefato marca
essa linha como `comparable: false`.

---

## O preço, por extenso

### 1. Atraso — e ele é medido, não estimado

Logo depois de uma escrita, o modelo de leitura está **atrasado**. O artefato
publica `3` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.eventsBehind -->
eventos de atraso, e o gerador **recusa publicar** se esse número for zero: um
CQRS cuja leitura está sempre fresca é um CQRS que está sendo atualizado dentro
da transação de escrita.

**A unidade é o evento, nunca o milissegundo.** É a mesma manobra que "O
problema do tempo" fixou no plano do WebSocket: quando a pergunta é temporal, a
unidade é discreta. `eventsBehind` é profundidade de fila mais a distância entre
a cabeça do journal e a posição aplicada — duas contagens.

**E há um achado nessa medição que não estava no enunciado.** A resposta
atrasada é um estado que o banco **teve**; o fan-out, no mesmo instante, devolve
uma combinação que o banco **nunca teve** — é a leitura rasgada que o mesmo
artefato publica desde a Fase 1. As duas estratégias erram de formas diferentes:
*atrasada e consistente* contra *fresca e rasgada*. Nenhuma das duas é "a
certa"; o que muda é qual erro o sistema prefere.

**O que a conta NÃO vê, e vai dito:** um fato que ainda esteja no *outbox* de um
serviço — gravado pela aplicação e ainda não publicado pelo relay — também é
atraso, e `eventsBehind` não o enxerga, porque `readmodel_app` não alcança
schema de serviço nenhum. É a fronteira do repositório aparecendo dentro da
própria medição do atraso.

### 2. Reprocessamento — e sem ele isto aqui é cache

A projeção é esvaziada e reconstruída do journal pela **mesma função** que
aplica um evento vindo do broker, e o resultado é idêntico.

Duas defesas, e as duas existem porque a primeira sozinha é insuficiente:

- **`rowsAfterClear` tem de ser `0` <!-- hi:results[patient-history].reprocessing.rowsAfterClear -->**,
  medido dentro da transação de reconstrução, entre o `DELETE` e a reaplicação.
  A projeção é idempotente: um reprocessamento que reaplicasse por cima das
  linhas que nunca apagou devolveria o mesmo resultado **sem nunca ter
  reconstruído nada**.
- **Uma linha envenenada**, escrita direto na tabela de resposta, que nenhuma
  entrada do journal pode produzir. Ela tem de desaparecer. Uma reconstrução que
  só reaplicasse a deixaria lá, e `rowsAfterClear` sozinho não pegaria o caso de
  alguém esvaziar e depois reinserir.

**O que o reprocessamento NÃO prova:** que o *journal* pode ser perdido e
recuperado. O journal é a cópia que o lado de leitura tem dos fatos;
reconstruir sem ele exigiria que os três serviços republicassem, e nada neste
repositório faz isso. Declarado, não testado.

### 3. Duplicação de dado — e ela é estrutural

O mesmo fato vive em três lugares: no outbox do serviço que o publicou, no
journal do modelo de leitura e na linha da tabela de resposta.

A pergunta óbvia é "por que não reprocessar relendo os outboxes em vez de
guardar uma segunda cópia?". A resposta é o código de erro do Postgres:
`readmodel_app` recebe `42501` ao tentar `SELECT * FROM ehr.outbox`, e
`role-isolation.spec.ts` assere isso. Um reprocessamento que atravessasse a
fronteira faria o modelo de leitura desfazer a separação que ele existe para
tornar suportável.

**A duplicação é o preço de não atravessar.** Um sistema com um *event store*
compartilhado pagaria menos armazenamento e mais acoplamento; este paga o
contrário, e a escolha está aqui para ser revista quando o custo mudar de lado.

### 4. Uma dependência de ordem que o modelo de leitura NÃO elimina

A projeção precisa ver `prescription.created` antes de `dispensation.confirmed`,
e não há como evitar: para criar a linha é preciso o identificador do paciente,
e `dispensation.confirmed` é publicado pela **Farmácia**, que não sabe o que é
um paciente. É exatamente a mesma ausência que faz o fan-out ter duas rodadas.

**O que o CQRS compra não é a eliminação dessa dependência — é pagá-la uma vez,
no lado de escrita, em vez de a cada leitura.** E ela é suportável porque é
*causal*: a Farmácia só confirma uma dispensação depois de o Prontuário ter
publicado a prescrição, porque é esse evento que aciona a reserva.

Quando ela quebrar, a projeção **falha alto**: `UnknownEntry`, em vez de um
`UPDATE` que não acerta nenhuma linha. Um modelo de leitura silenciosamente
errado é o pior desfecho possível para um lado de leitura, e fail-closed aqui é
a mesma escolha que a trilha de auditoria da §7.5 faz.

### 5. Mais um schema, mais uma conexão

A faxina do banco de demonstração passou a custar
`5` <!-- hi:results[patient-history].fixture.resetConnectionsRequired --> conexões,
uma por role — eram duas na Fase 1, três na Fase 2 e quatro na Fase 3. O modelo
de leitura resolve o custo da **leitura** e não resolve este: ele é mais uma
fronteira, e cada fronteira nova é mais uma conexão em tudo o que precisa
atravessar o sistema inteiro.

---

## O que **não** foi decidido, e por quê

### O fan-out não foi removido

`yarn benchmark:patient-history` executa **as duas estratégias**, hoje e sempre,
e o `results.json` tem as duas colunas lado a lado. Não há `skip`, não há
arquivo removido, não há caminho morto.

A razão é a §7.3 do plano por extenso: *"o erro fácil seria apagar o fan-out
quando o modelo de leitura chegar. Ele fica. Um leitor que chegue no fim ainda
roda o problema."* Um repositório que mostra só a solução pede que se acredite
no problema.

### O gateway continua perguntando a posse ao serviço dono

A Fase 3b declarou, em dois lugares, que o schema `readmodel` seria o gatilho
para tirar a lista de pacientes de dentro do token e a chamada de posse do
caminho de autorização: `gateway_app` poderia receber `SELECT` ali sem
atravessar fronteira de serviço nenhuma.

**O gatilho foi alcançado e a mudança NÃO foi feita**, por uma razão que só
ficou clara construindo esta fase: o modelo de leitura é **atrasado por
construção**. Autorizar sobre dado atrasado significa que revogar uma
responsabilidade clínica passaria a depender de o consumidor ter sido acionado —
e "o médico ainda enxerga o paciente porque a projeção está três eventos atrás"
é um modo de falha de **segurança**, não de leitura.

O gatilho continua declarado, e agora com a condição que faltava: ele vale no
dia em que a projeção de autorização for **síncrona com a escrita** — o que é
outra decisão, e provavelmente outro componente.

### Nada reage à saída da projeção

Não há `patient.history.projected`. O schema `readmodel` não tem outbox, e o
teste que compara as tabelas dos quatro schemas assere a ausência. Um evento
publicado para ninguém poria no grafo do `saga-debuggability` uma aresta que não
existe.

### O consumidor não é um daemon

A projeção é acionada por chamada — `POST /internal/messaging/pump` —, como todo
o resto da mensageria deste repositório. Não há `setInterval`, não há
`channel.consume` permanente, não há `sleep`.

Isso é uma limitação **e** uma condição da demonstração. Um consumidor permanente
convergiria sozinho, em algum momento que nenhum teste consegue pinar, e a prova
de que o modelo **fica atrasado** viraria uma corrida. Em produção o pump viria
de um agendador; o que falta para isso é um processo que o chame sozinho, e isso
não é desta fase.

---

## Uma afirmação que morreu nesta fase

O artefato publicava, desde a Fase 1, o campo `comparison.readModel` com
`available: false` e `arrivesInPhase: 4`. Ele **não existe mais**: descrevia uma
ausência que deixou de existir, e mantê-lo com significado novo seria a forma
mais silenciosa de um artefato passar a mentir — a mesma lição que a Fase 3 pagou
com `sequentialRequests` e `parallelisableRequests`.

A troca está declarada no `$comment` do `results.json` e tem teste próprio em
`benchmark/patient-history/patient-history.spec.ts`.

E uma segunda, em `benchmark/saga-debuggability/graph.ts`: o campo
`eventsWithNoSubscriber` virou `eventsNoSagaParticipantReactsTo`. O nome era
verdadeiro enquanto as tabelas de reação eram os únicos assinantes do exchange;
o modelo de leitura assina sete tipos, quatro deles estavam naquela lista, e
"ninguém assina" ficou falso. **O grafo não mudou** — ele responde "quem precisa
conhecer quem *para a saga funcionar*", e o modelo de leitura não executa passo
nenhum. O que mudou foi o nome dizer qual é o escopo.

---

## Consequências

**Ganhos verificáveis:**

- A pergunta que atravessa três serviços é respondida por **uma** requisição,
  contra **um** processo, com **uma** leitura no banco.
- A resposta sobrevive à queda dos três serviços de negócio: o artefato mede o
  modelo de leitura respondendo com os três mortos, e falhando quando ele
  próprio morre.
- A leitura rasgada **desaparece** nesta estratégia, porque uma leitura é um
  instantâneo. Não há janela entre duas leituras quando só há uma.

**Custos aceitos:**

- Consistência eventual, publicada em eventos, com o teste que prova que a
  inconsistência existe.
- Dado duplicado em três lugares, estrutural e não acidental.
- Um processo, um schema, um role e uma fila a mais.
- O lado de leitura só se escreve por evento: não há rota de escrita, e a
  política não tem nenhuma regra de escrita para `patient_history`.

**Gatilhos de revisão:**

1. **Uma segunda projeção sobre o mesmo journal** — hoje `projection_state` tem
   uma linha e o nome da projeção; uma segunda é uma linha a mais e nenhuma
   mudança de forma.
2. **O journal crescer a ponto de o reprocessamento não caber numa transação** —
   aí entra um *snapshot*, e o reprocessamento passa a ser "do último snapshot
   para a frente". Nada do código atual depende de não haver snapshot.
3. **Autorização sobre o modelo de leitura** — ver acima: ela exige a projeção
   síncrona, que é outra decisão.
4. **O consumidor virar daemon** — o dia em que houver um agendador, e com ele a
   necessidade de medir o atraso em tempo e não só em eventos. Esse dia é
   também o dia do `benchmark/latency/`.
