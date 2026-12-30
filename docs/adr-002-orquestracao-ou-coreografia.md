# ADR-002 — Orquestração ou coreografia na saga de prescrição

**Situação:** aceita · **Data:** 30/12/2026 · **Fase:** 2 (MVP, marco `m2`)
**Substitui:** nada · **Afeta:** `docs/arquitetura/03-estilo-arquitetural.md`

---

## Contexto

A §7.2 do enunciado pede as duas variantes de SAGA lado a lado e faz uma
pergunta específica: *"quando a saga falha no meio, qual delas é depurável?
Métrica: passos para rastrear uma saga falha, e quem precisa conhecer quem."*

Pedir "a métrica" e responder com adjetivo é o modo de falha que este
portfólio já cometeu duas vezes — "gRPC por baixa latência" sem medição de
latência, "a forma vencedora do lab" sobre um lab sem resultado. Então este
ADR obedece à disciplina da §6.6: **ele constrange a própria forma, nunca o
número**. Toda afirmação numérica daqui carrega âncora invisível que resolve
em `benchmark/saga-debuggability/results.json`, e `scripts/prose-guard.spec.ts`
falha se alguma divergir.

As duas variantes existem sobre **os mesmos sete passos** — quatro para a
frente e três compensações —, declarados uma vez em `packages/saga/` e reusados
pelos dois caminhos. A asserção que impede a duplicação é de identidade
referencial, não de igualdade: duas cópias com o mesmo conteúdo passariam num
`toEqual` e seriam exatamente a diferença que esta medição mediria por engano.
**A única coisa que difere entre as duas é quem decide a ordem.**

---

## A evidência

`4` <!-- hi:results[saga-debuggability].matrix.failurePoints --> pontos de
falha × `2` <!-- hi:results[saga-debuggability].matrix.variants --> variantes +
`2` <!-- hi:results[saga-debuggability].matrix.happyPaths --> caminhos felizes
= `10` <!-- hi:results[saga-debuggability].matrix.scenarios --> cenários, cada
um contra três processos, um RabbitMQ e um Postgres de verdade. Os
`8` <!-- hi:results[saga-debuggability].matrix.scenariosWithANegativeControl -->
que falham carregam, cada um, as três asserções do plano: o passo compensado
executou, o valor literal voltou, e **o controle negativo terminou em sucesso**.
As `3` <!-- hi:results[saga-debuggability].matrix.compensationsDeclared -->
compensações da saga são exercitadas pela matriz.

A medição abaixo é sobre **uma** execução falha por variante — a linha S4, a
mais longa, em que o último passo nunca chega e a cadeia inteira roda de trás
para a frente.

### Os cinco campos da §7.2

| Campo | Orquestração | Coreografia |
|---|---|---|
| `stepsToTrace` | `1` <!-- hi:results[saga-debuggability].variants.orchestration.stepsToTrace --> | `2` <!-- hi:results[saga-debuggability].variants.choreography.stepsToTrace --> |
| `servicesToInspect` | `1` <!-- hi:results[saga-debuggability].variants.orchestration.servicesToInspect --> | `2` <!-- hi:results[saga-debuggability].variants.choreography.servicesToInspect --> |
| `edges.whoKnowsWhom` | `7` <!-- hi:results[saga-debuggability].variants.orchestration.edges.whoKnowsWhom --> | `8` <!-- hi:results[saga-debuggability].variants.choreography.edges.whoKnowsWhom --> |
| `servicesChangedToAddStep` | `2` <!-- hi:results[saga-debuggability].variants.orchestration.servicesChangedToAddStep --> | `3` <!-- hi:results[saga-debuggability].variants.choreography.servicesChangedToAddStep --> |
| `correlationLookups` | `1` <!-- hi:results[saga-debuggability].variants.orchestration.correlationLookups --> | `2` <!-- hi:results[saga-debuggability].variants.choreography.correlationLookups --> |

### E o campo em que a coreografia ganha

| Campo | Orquestração | Coreografia |
|---|---|---|
| `servicesThatMustBeUpToStart` | `3` <!-- hi:results[saga-debuggability].variants.orchestration.servicesThatMustBeUpToStart --> | `1` <!-- hi:results[saga-debuggability].variants.choreography.servicesThatMustBeUpToStart --> |

Este campo não é decoração de equilíbrio. Ele está no artefato porque **uma
comparação em que um lado vence todas as linhas é uma comparação cujos campos
foram escolhidos**, e ele é medido do mesmo jeito que o `patient-history` mede
amplificação de falha: derrubando um processo. Com a Farmácia morta, a receita
coreografada é aceita e fica `pending`; a orquestrada é respondida, e a
resposta é que ela **compensou**. A diferença não é "uma funciona e a outra
não": é se a prescrição sobrevive à Farmácia estar fora do ar.

---

## Decisão

**A saga de prescrição deste repositório é conduzida por ORQUESTRAÇÃO.** A
coreografia permanece construída, exercitada pelos mesmos
`10` <!-- hi:results[saga-debuggability].matrix.scenarios --> cenários e
mantida viva, porque ela é metade da comparação que a §2.2 pede e porque é ela
que sustenta a única vantagem medida do outro lado.

A decisão tem três apoios, e os três são números.

**1. Reconstruir uma saga falha custa um lugar contra dois.** `stepsToTrace`
vale `1` <!-- hi:results[saga-debuggability].variants.orchestration.stepsToTrace -->
na orquestração e `2` <!-- hi:results[saga-debuggability].variants.choreography.stepsToTrace -->
na coreografia, e `correlationLookups` acompanha, com `1` <!-- hi:results[saga-debuggability].variants.orchestration.correlationLookups -->
contra `2` <!-- hi:results[saga-debuggability].variants.choreography.correlationLookups -->.
A diferença não foi desenhada para a medição: ela cai de "quem executa
escreve". O log da coreografia está partido entre `ehr.saga_log` e
`pharmacy.saga_log`, e **nenhum role alcança os dois** — é a mesma recusa
`42501` <!-- hi:results[patient-history].deniedJoin.sqlstate --> que o
artefato da §7.3 publica. A união existe só na cabeça de quem está depurando.

**2. Nenhum lugar da coreografia tem a saga inteira.** A execução medida deixa
`17` <!-- hi:results[saga-debuggability].variants.choreography.entriesTotal -->
linhas de log, e o maior fragmento tem
`9` <!-- hi:results[saga-debuggability].variants.choreography.entriesInLargestArtefact -->.
Na orquestração as `19` <!-- hi:results[saga-debuggability].variants.orchestration.entriesTotal -->
linhas estão todas no mesmo lugar. E só o mediador escreve `concluded`: na
coreografia **ninguém sabe que a saga acabou**, e o desfecho é lido do estado.
Isso é achado, não buraco — um log central na coreografia exigiria um
componente que soubesse quando ela começa e acaba, que é um orquestrador com
outro nome.

**3. Inserir um passo no meio mexe em um serviço a mais.**
`servicesChangedToAddStep` vale `2` <!-- hi:results[saga-debuggability].variants.orchestration.servicesChangedToAddStep -->
contra `3` <!-- hi:results[saga-debuggability].variants.choreography.servicesChangedToAddStep -->,
e o serviço a mais é **a Farmácia, que não tem nada a ver com o passo novo**: o
gatilho dela mudou, porque um passo entrou antes do que ela executa. Na
orquestração a inserção é uma linha na lista de
`packages/saga/orchestration/sequence.ts` e a Farmácia não muda nada. O número
veio de duas branches descartáveis com `tsc --noEmit` limpo, cujos `git diff`
estão versionados em `benchmark/saga-debuggability/fifth-step/`:
`15` <!-- hi:results[saga-debuggability].variants.orchestration.fifthStep.filesChanged -->
arquivos e `348` <!-- hi:results[saga-debuggability].variants.orchestration.fifthStep.linesAdded -->
linhas acrescentadas de um lado,
`17` <!-- hi:results[saga-debuggability].variants.choreography.fifthStep.filesChanged -->
e `449` <!-- hi:results[saga-debuggability].variants.choreography.fifthStep.linesAdded -->
do outro.

### A hipótese que caiu, e ela caiu para o lado certo

O plano previa que a orquestração ganharia em `stepsToTrace` e em
`servicesChangedToAddStep`, e que a coreografia ganharia em acoplamento de
execução. **A primeira metade se confirmou; a segunda só se confirmou depois de
ser medida de um jeito que o plano não previa.**

A previsão escrita era "o `pharmacy` não precisa estar de pé para o `ehr`
publicar" — uma afirmação sobre publicação. Medida assim, ela é verdadeira e
vazia: publicar no outbox é uma escrita local nas duas variantes. O que a
medição precisou fazer para a afirmação ter conteúdo foi **derrubar o processo
e começar a saga**, e aí o número apareceu:
`3` <!-- hi:results[saga-debuggability].variants.orchestration.servicesThatMustBeUpToStart -->
contra `1` <!-- hi:results[saga-debuggability].variants.choreography.servicesThatMustBeUpToStart -->.

E caiu uma previsão que este ADR trazia escrita antes de medir: a de que
`edges.whoKnowsWhom` separaria claramente as duas. Ele vale
`7` <!-- hi:results[saga-debuggability].variants.orchestration.edges.whoKnowsWhom -->
contra `8` <!-- hi:results[saga-debuggability].variants.choreography.edges.whoKnowsWhom -->
— **uma aresta de diferença, que não sustenta conclusão nenhuma**. A contagem
de arestas é uma métrica ruim para esta pergunta, e o que de fato separa as
duas é onde as arestas moram: `1` <!-- hi:results[saga-debuggability].variants.orchestration.edges.componentsHoldingTheWiring -->
componente carrega a fiação inteira na orquestração, contra
`2` <!-- hi:results[saga-debuggability].variants.choreography.edges.componentsHoldingTheWiring -->
na coreografia, e nenhum dos dois a tem completa. Publicar o
`7` <!-- hi:results[saga-debuggability].variants.orchestration.edges.whoKnowsWhom -->
contra `8` <!-- hi:results[saga-debuggability].variants.choreography.edges.whoKnowsWhom -->
sem esta frase seria publicar um número que parece dizer alguma coisa e não diz.

---

## Consequências

### O que se ganha

- **Uma saga falha se lê num lugar.** Um `SELECT` por `saga_id` em
  `saga.saga_log` devolve a execução inteira, com `started`, `completed`,
  `failed` e `concluded` em ordem de gravação.
- **O motivo da falha chega inteiro ao fim da cadeia.** O mediador carrega o
  `reason` porque ele estava lá quando a falha aconteceu.
- **A ordem está num arquivo só**, e uma regra de `dependency-cruiser` por
  alcançabilidade impede qualquer serviço de chegar nele.

### O que se perde, e está declarado

- **O acoplamento de execução.** O mediador precisa dos
  `3` <!-- hi:results[saga-debuggability].variants.orchestration.servicesThatMustBeUpToStart -->
  processos de pé para conduzir a saga até o fim. É o preço, e ele está medido.
- **O mediador é um ponto de concentração.** Ele não é ponto único de falha no
  sentido forte — a saga interrompida fica no log e pode ser retomada —, mas é
  o único componente que precisa ser alterado quando qualquer passo muda.
- **O custo da coreografia que apareceu sozinho, e que o ADR registra porque é
  material de projeto:** o MOTIVO não viaja além da primeira compensação. `C1`
  acionado por `stock.reservation.failed` notifica o prescritor com a recusa
  real; acionado por `reservation.released` — a cadeia longa, em que a falha
  aconteceu três saltos atrás — ele escreve apenas que a saga compensou. Fazer
  os dois coincidirem exigiria pôr `reason` em todo evento de compensação, isto
  é, fazer cada evento carregar o estado da saga: a orquestração com outro nome.

### A assimetria de S1, que a matriz encontrou

Na orquestração, uma recusa clínica em S1 deixa
`1` <!-- hi:results[saga-debuggability].readingTheLog.domainRefusalLeaves -->
entrada `failed` no log do mediador, porque o identificador da saga já tinha
sido alocado. Na coreografia, S1 é o ato que **cria** a saga, dentro da
requisição HTTP: uma recusa ali significa que a saga nunca existiu — sem
identificador, sem correlação, sem fragmento de log em lugar nenhum. O que o
operador tem é o código HTTP da recusa, e só. É a mesma falha de domínio deixando rastro
em um lugar e em nenhum.

### Lendo o log: recusa contra transporte

Uma recusa de domínio deixa `1` <!-- hi:results[saga-debuggability].readingTheLog.domainRefusalLeaves -->
entrada `failed`; uma falha de transporte deixa
`3` <!-- hi:results[saga-debuggability].readingTheLog.injectedFaultLeaves -->.
Os dois casos não podem ser confundidos lendo o log, e isso vale nas duas
variantes porque as duas usam a mesma política de tentativa.

### Quando a própria compensação falha

A mensagem vai para a dead-letter exchange depois de
`3` <!-- hi:results[saga-debuggability].readingTheLog.injectedFaultLeaves -->
tentativas — contagem, nunca tempo —, o log registra `compensation_failed` com
o passo nomeado, e a saga **não** é concluída. A partir daí a resolução é
**intervenção humana**. A DLQ não tem consumidor, e isso é decisão declarada:
tirar mensagem de lá é trabalho de gente.

---

## O que estes testes não provam

Cinco limitações, nomeadas. Uma SAGA que alega se recuperar de tudo é uma SAGA
que não foi exercitada; um conjunto de testes que alega provar tudo é um
conjunto que não foi lido.

**1. Não provam crash real entre o commit e a publicação.** Nenhum teste mata
um processo no meio de uma transação. O que fecha essa janela estruturalmente é
o outbox transacional — estado e evento gravados na mesma transação, com um
relay publicando depois —, e é por isso que ele é obrigatório. O que resta não
provado é o relay morrer com mensagens em voo; isso é mitigado pela reentrega
do broker e **declarado**, não testado.

**2. Não provam reversibilidade de verdade — e "prescritor notificado" é uma
afirmação sobre o barramento, não sobre o médico.** O sistema compensa uma
RESERVA. Um medicamento controlado já fisicamente entregue ao paciente não
volta por evento nenhum. A SAGA registra a INTENÇÃO de reverter; o mundo não
reverte. Pela mesma razão, "o prescritor foi notificado" significa, aqui,
"`prescription.unfulfilled` foi publicado e consumido" — nada verifica que
alguém leu. Este é o limite honesto do padrão neste domínio.

**3. Não provam comportamento sob carga.** A concorrência é testada com
interleaving pinado de duas sagas disputando a última unidade, não com cem
simultâneas. Contenção de lock real, fila crescendo e retentativa em massa
estão fora. O que o teste prova é que a corrida tem um vencedor e que o estoque
não fica negativo — a restrição `reserved <= quantity` recusa, pelo SQLSTATE de
violação de CHECK, qualquer tentativa de reservar mais do que existe.

**4. Não provam partição de rede.** O broker, o banco e os três processos estão
no mesmo host do compose. Partição, split-brain, relógio dessincronizado e
reordenação de mensagens entre nós estão inteiramente fora. O injetor derruba
chamadas; ele não divide a rede em duas metades que continuam vivas.

**5. Não provam o caso em que a chamada CHEGOU e a resposta se perdeu.** Esta é
a limitação que a construção desta fase revelou, e é a mais desconfortável das
cinco. Os três limites de injeção derrubam a chamada **antes** de o serviço
executá-la: o interceptor gRPC responde `UNAVAILABLE` sem que a mensagem chegue
ao handler, e o `beforeHandler` do servidor JSON responde com o código de
serviço indisponível antes de a rota rodar. O caso difícil é o oposto — o efeito aconteceu, a resposta se perdeu, e
quem chamou tenta de novo. A idempotência cobre esse caso por construção, com
inbox chaveado por `<sagaId>:<Step>`, e ela é **provada por reentrega explícita
no caminho AMQP**: a mesma mensagem, com o mesmo `eventId`, publicada de novo.
Mas o caminho do mediador — gRPC e REST — nunca vê uma resposta perdida nesta
suíte. O mecanismo é o mesmo nos dois lados e isso está conferido; o cenário
não é.

---

## Alternativas consideradas

**Só coreografia.** Recusada pelo número: `stepsToTrace`
`2` <!-- hi:results[saga-debuggability].variants.choreography.stepsToTrace -->
e `servicesToInspect` `2` <!-- hi:results[saga-debuggability].variants.choreography.servicesToInspect -->,
com nenhum componente conhecendo o desfecho. Mantida construída porque é metade
da comparação e porque é ela que sustenta `servicesThatMustBeUpToStart`
`1` <!-- hi:results[saga-debuggability].variants.choreography.servicesThatMustBeUpToStart -->.

**Um motor de saga pronto (Temporal, Camunda).** Recusado por escopo: o
enunciado pede a comparação entre dois estilos de coordenação, e um motor
responde a pergunta "qual motor" em vez de "qual estilo". A decisão é de
estudo, não de produção.

**Orquestração dentro do Prontuário.** Recusada porque faria o Prontuário ser o
orquestrador por acidente de localização, e a comparação ficaria viciada antes
de começar: os dois lados precisam atravessar a mesma rede para que
`servicesToInspect` signifique a mesma coisa nos dois.

---

## Como verificar esta decisão

```
yarn test                               a matriz de dez cenarios e os tres testes de reentrega, ordem e concorrencia
yarn benchmark:saga-debuggability       regenera results.json; o CI compara com git diff --exit-code
git apply --check benchmark/saga-debuggability/fifth-step/*.patch
docker compose up -d --build --wait && yarn demo:saga
```
