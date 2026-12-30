# A depurabilidade das duas variantes, medida

A §7.2 do enunciado pergunta: *"quando a saga falha no meio, qual delas é
depurável? Métrica: passos para rastrear uma saga falha, e quem precisa
conhecer quem."*

Este diretório responde com **contagem**, nunca com adjetivo. `results.json` é
gerado por `yarn benchmark:saga-debuggability`, contra três processos de
verdade, um Postgres de verdade e um RabbitMQ de verdade, e o CI o regenera e
compara com `git diff --exit-code`.

> **Dados sintéticos.** Tudo o que aparece aqui sai do seed versionado. Nenhum
> nome, CRM ou receita corresponde a pessoa real.

## A execução medida

A linha **S4** da matriz, nas duas variantes: o último passo nunca chega e a
cadeia inteira — C3, C2, C1 — roda de trás para a frente. Ela é a mais longa
que existe nesta saga, e é declarada no mesmo arquivo de onde
`packages/saga/compensation/matrix.spec.ts` tira a linha que exercita. Dois
lugares declarando "a falha em S4" é como os dois passam a falar de coisas
diferentes.

A falha é injetada no **limite de transporte**, por plano explícito chaveado
pelo identificador da saga, em todas as tentativas. Nada é sorteado e nada é
simulado: o código de compensação que roda em seguida é o de produção.

## Os cinco campos da tabela da §7.2

| Campo | Orquestração | Coreografia | De onde sai |
|---|---|---|---|
| `stepsToTrace` | `1` <!-- hi:results[saga-debuggability].variants.orchestration.stepsToTrace --> | `2` <!-- hi:results[saga-debuggability].variants.choreography.stepsToTrace --> | artefatos que de fato carregam linha desta saga, contados sobre a execução |
| `servicesToInspect` | `1` <!-- hi:results[saga-debuggability].variants.orchestration.servicesToInspect --> | `2` <!-- hi:results[saga-debuggability].variants.choreography.servicesToInspect --> | quantos serviços têm log a ler |
| `edges.whoKnowsWhom` | `7` <!-- hi:results[saga-debuggability].variants.orchestration.edges.whoKnowsWhom --> | `8` <!-- hi:results[saga-debuggability].variants.choreography.edges.whoKnowsWhom --> | extraído por script do registro de reações e dos passos, nunca escrito à mão |
| `servicesChangedToAddStep` | `2` <!-- hi:results[saga-debuggability].variants.orchestration.servicesChangedToAddStep --> | `3` <!-- hi:results[saga-debuggability].variants.choreography.servicesChangedToAddStep --> | `git apply --numstat` sobre os dois patches de `fifth-step/` |
| `correlationLookups` | `1` <!-- hi:results[saga-debuggability].variants.orchestration.correlationLookups --> | `2` <!-- hi:results[saga-debuggability].variants.choreography.correlationLookups --> | buscas por `saga_id` até a causa raiz |

E o campo que **a coreografia ganha**, medido derrubando um processo:

| Campo | Orquestração | Coreografia |
|---|---|---|
| `servicesThatMustBeUpToStart` | `3` <!-- hi:results[saga-debuggability].variants.orchestration.servicesThatMustBeUpToStart --> | `1` <!-- hi:results[saga-debuggability].variants.choreography.servicesThatMustBeUpToStart --> |

Ele está aqui por uma razão de método: **uma comparação em que um lado vence
todas as linhas é uma comparação cujos campos foram escolhidos.** Com a
Farmácia morta, a receita coreografada é aceita e fica `pending`; a orquestrada
é respondida, e a resposta é que ela **compensou**.

## O que o número esconde, e o artefato mostra

A saga medida deixa `17`
<!-- hi:results[saga-debuggability].variants.choreography.entriesTotal -->
linhas de log na coreografia, e o maior fragmento tem `9`
<!-- hi:results[saga-debuggability].variants.choreography.entriesInLargestArtefact -->.
Nenhum lugar do sistema tem a saga inteira: a união é montada por quem está
depurando, com dois roles que não se alcançam — a mesma recusa `42501` que
`benchmark/patient-history/` publica. Na orquestração as `19`
<!-- hi:results[saga-debuggability].variants.orchestration.entriesTotal -->
linhas estão todas no mesmo lugar.

Só o mediador escreve `concluded`. Na coreografia **ninguém sabe que a saga
acabou**, e isso é achado e não buraco: um log central ali exigiria um
componente que soubesse quando ela começa e acaba — um orquestrador com outro
nome.

## Lendo o log: recusa × transporte

Uma recusa de domínio deixa `1`
<!-- hi:results[saga-debuggability].readingTheLog.domainRefusalLeaves -->
entrada `failed`; uma falha injetada deixa `3`
<!-- hi:results[saga-debuggability].readingTheLog.injectedFaultLeaves -->.
A diferença não é cosmética: uma recusa não se tenta de novo, porque o estado
do mundo não muda entre uma tentativa e a seguinte. Os dois casos não podem ser
confundidos lendo o log.

## O quinto passo, executado e não estimado

`AuthoriseCoverage` (Prontuário), **inserido entre S2 e S3**, desfeito por
`RevokeCoverageAuthorisation`. No meio e não no fim: um passo apendado não
obriga nenhum passo existente a mudar em nenhuma das duas variantes, e a
pergunta da §7.2 é precisamente sobre o que o vizinho precisa saber.

Duas branches descartáveis, uma por variante, com `tsc --noEmit` limpo nas
duas. O `git diff` de cada uma está versionado em `fifth-step/`, e o gerador
roda `git apply --numstat` sobre eles toda vez — o número não é copiado de uma
anotação, e `git apply --check` prova que os patches ainda correspondem a este
commit.

| | Orquestração | Coreografia |
|---|---|---|
| arquivos alterados | `15` <!-- hi:results[saga-debuggability].variants.orchestration.fifthStep.filesChanged --> | `17` <!-- hi:results[saga-debuggability].variants.choreography.fifthStep.filesChanged --> |
| linhas acrescentadas | `348` <!-- hi:results[saga-debuggability].variants.orchestration.fifthStep.linesAdded --> | `449` <!-- hi:results[saga-debuggability].variants.choreography.fifthStep.linesAdded --> |
| linhas removidas | `3` <!-- hi:results[saga-debuggability].variants.orchestration.fifthStep.linesRemoved --> | `10` <!-- hi:results[saga-debuggability].variants.choreography.fifthStep.linesRemoved --> |
| componentes que carregam a fiação | `1` <!-- hi:results[saga-debuggability].variants.orchestration.edges.componentsHoldingTheWiring --> | `2` <!-- hi:results[saga-debuggability].variants.choreography.edges.componentsHoldingTheWiring --> |

**O serviço a mais da coreografia é a Farmácia, e ela não tem nada a ver com o
passo novo.** O gatilho dela mudou: `ConfirmDispensation` era acionado por
`stock.reserved` e passou a ser acionado por `coverage.authorised`. Na
orquestração a Farmácia não muda uma linha — a inserção é uma linha na lista de
`packages/saga/orchestration/sequence.ts`.

As branches **compilam e não passam na suíte**, e a distinção é declarada:
`matrix.spec.ts` pina os quatro passos pelo nome. Isso não é um teste quebrado;
é a matriz sendo especificação. Um quinto passo é uma mudança de contrato da
saga.

## O que esta medição não diz

- Ela mede **uma** execução falha por variante, a mais longa. Outras linhas da
  matriz produziriam outros números, e os menores seriam favoráveis às duas.
- `servicesChangedToAddStep` depende do passo escolhido. Um passo apendado no
  fim empataria; um passo da Farmácia mudaria os contratos gRPC nos dois lados.
  O passo e o lugar estão declarados acima para que o número possa ser
  reavaliado em vez de citado.
- Nada aqui é sobre **tempo**. Nenhum milissegundo entra neste arquivo, e
  "depurável" aqui significa "quantos lugares é preciso abrir", não "quão
  rápido".
