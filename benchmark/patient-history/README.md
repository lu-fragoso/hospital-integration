# O custo da autonomia de dados — e a resolução dele, lado a lado

> **A frase que estava aqui morreu na Fase 4.** Durante três fases este arquivo
> abria com *"este é o custo; nada neste repositório o resolve ainda"*, e era
> verdade. O CQRS chegou, e a frase saiu — porque mantê-la seria a mesma classe
> de mentira que este repositório existe para impedir.
>
> **O que NÃO saiu foi o problema.** A estratégia `fan_out` continua medida em
> toda execução, não foi removida e não foi marcada como `skip`. Quem chegar no
> fim ainda roda o custo.

Este diretório mede o preço de uma decisão que o repositório tomou cedo:
*Database per Service*. Cada serviço tem o seu schema e o seu role, e nenhum
alcança o do outro. A autonomia é real — e a conta chega na primeira pergunta
que atravessa a fronteira.

A pergunta é o histórico completo de um paciente: **todas as prescrições dele
e, para cada uma, se a Farmácia dispensou; e todos os exames dele e, para cada
um, se o Laboratório laudou**. Era uma consulta. Deixou de ser. E agora voltou a
ser uma — por outro caminho, e com outro preço.

`git log --follow benchmark/patient-history/` prova a ordem: o problema foi
publicado na **Fase 1**, sem solução, e ficou assim por três fases.

---

## Como rodar

```bash
docker compose up -d --wait     # Postgres e RabbitMQ
yarn db:migrate
yarn benchmark:patient-history
```

O gerador **sobe os quatro processos ele mesmo**, como processos filhos, em
portas próprias (4910, 4920/4921, 4930/4932/4933, 4950) para poder rodar com o
`docker compose` de pé.

> **Ele reinicia o banco.** Cada fase da medição começa devolvendo o Postgres
> ao estado em que as migrations o deixaram — inclusive as sequências — e
> esvaziando as filas. É o que torna duas execuções idênticas, e é o motivo
> pelo qual ele não deve ser apontado para dados que importem.

---

## As duas estratégias, lado a lado

| | `fan_out` | `read_model` |
|---|---|---|
| Requisições | `3` <!-- hi:results[patient-history].strategies.fan_out.requests --> | `1` <!-- hi:results[patient-history].strategies.read_model.requests --> |
| Rodadas | `2` <!-- hi:results[patient-history].strategies.fan_out.waves --> | `1` <!-- hi:results[patient-history].strategies.read_model.waves --> |
| Requisições na corrente mais longa | `2` <!-- hi:results[patient-history].strategies.fan_out.requestsOnTheLongestChain --> | `1` <!-- hi:results[patient-history].strategies.read_model.requestsOnTheLongestChain --> |
| Serviços que precisam estar de pé | `3` <!-- hi:results[patient-history].strategies.fan_out.servicesThatMustBeUp --> | `1` <!-- hi:results[patient-history].strategies.read_model.servicesThatMustBeUp --> |
| Leituras no banco para responder | não medido | `1` <!-- hi:results[patient-history].strategies.read_model.readsToAnswer --> |
| Bytes de resposta | `1074` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.total --> | `363` <!-- hi:results[patient-history].strategies.read_model.responseBytes.total --> |
| **Eventos de atraso logo após a escrita** | **0** | `3` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.eventsBehind --> |

**A última linha é o preço, e ela está na mesma tabela de propósito.** Uma
comparação que publicasse só as seis primeiras seria propaganda.

**A linha dos bytes NÃO é economia.** O fan-out carrega tudo o que os três
serviços devolvem — itens de prescrição, posologia, painel —, e o modelo de
leitura carrega exatamente a resposta. A diferença é de *payload*, não de
estratégia. O artefato marca essa linha como `comparable: false`, e o campo
`whyTheseBytesAreNotASaving` está dentro do JSON.

**As duas respondem a MESMA coisa, e o benchmark recusa publicar se não
responderem.** O `sameDataGuard` compara cada estratégia com a consulta
privilegiada **e** as duas entre si, sobre a estrutura achatada inteira — tipo,
identificador, estado e vínculo de cada entrada. Comparar só os conjuntos de
identificadores deixaria passar a divergência mais provável de todas: uma
projeção que conhece a prescrição e não conhece a dispensação dela.

---

## O lado do problema: as quatro evidências

### 1. A consulta não roda

Não é "ficou mais difícil". Conectado como `ehr_app`, a consulta que responderia
a pergunta é **recusada pelo Postgres** com o SQLSTATE
`42501` <!-- hi:results[patient-history].deniedJoin.sqlstate -->, e a recusa é
gravada dentro do `results.json` — não apenas num teste.

Ela atravessa, desde a Fase 3, os schemas
`ehr, pharmacy, laboratory` <!-- hi:results[patient-history].deniedJoin.schemasCrossed -->.
A negação não ficou "mais forte" por isso — ela só passou a ter mais de uma
razão, e qualquer uma delas basta.

A **mensagem** do erro não entra no arquivo, e isso é decisão: o texto muda com
locale e versão do servidor. O que o teste assere e o artefato grava é o código.

E há o **controle**, que é o que transforma a recusa em evidência: a mesmíssima
consulta, rodada por um papel autorizado a atravessar os três schemas, devolve
`4` <!-- hi:results[patient-history].deniedJoin.control.rows --> linhas. A
consulta é legítima, os dados estão lá, e o que a impede é permissão.

> **É um `UNION ALL` e não um `JOIN` de três tabelas**, e a diferença não é
> estilo. Prescrições e exames são duas listas independentes do mesmo paciente;
> juntá-las por `JOIN` produziria o produto cartesiano.

### 2. A leitura rasgada

O fan-out faz leituras em duas rodadas e **não existe transação que cubra as
duas**. Uma escrita que caia entre elas aparece no resultado pela metade.

Aqui ela cai ali **por barreira explícita, não por corrida**: o medidor segura a
segunda rodada, executa a escrita inteira, e só então continua. Uma demonstração
que dependa de ganhar uma corrida é uma demonstração que algumas vezes não
acontece.

| | prescrição | dispensação |
|---|---|---|
| o banco **antes** da escrita | `pending` | nenhuma |
| o banco **depois** da escrita | `fulfilled` | `DSP-00001` |
| **o que o fan-out devolveu** | `pending` | `DSP-00001` |

A última linha **não é nenhum dos dois estados**. É uma combinação que o banco
nunca teve, em instante nenhum.

O **controle** está no mesmo arquivo: o mesmo fan-out, sem escrita entre as
rodadas, devolve `fulfilled` com a sua dispensação.

### 3. Requisições, rodadas e bytes

Contados contra os três serviços **de pé**, em processos separados, falando por
socket.

| | |
|---|---|
| Requisições | `3` <!-- hi:results[patient-history].strategies.fan_out.requests --> |
| Rodadas | `2` <!-- hi:results[patient-history].strategies.fan_out.waves --> |
| Requisições que podem sair juntas | `2` <!-- hi:results[patient-history].strategies.fan_out.requestsThatCanShareAWave --> |
| Bytes de resposta, Prontuário | `684` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.ehr --> |
| Bytes de resposta, Laboratório | `283` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.laboratory --> |
| Bytes de resposta, Farmácia | `107` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.pharmacy --> |
| Bytes de alvo de requisição | `108` <!-- hi:results[patient-history].strategies.fan_out.requestTargetBytes.total --> |

**O terceiro serviço acrescentou uma requisição e NÃO acrescentou uma rodada.**
Com dois serviços o fan-out era uma corrente: a Farmácia não tem o conceito de
paciente, então a lista de identificadores de prescrição só podia vir do
Prontuário. O Laboratório **tem** o conceito de paciente, e por isso a chamada a
ele não espera ninguém.

```
rodada 1:  ehr  ‖  laboratory
rodada 2:  pharmacy
```

O custo do fan-out tem **duas dimensões que crescem por motivos diferentes**: o
número de chamadas cresce com os serviços; a profundidade cresce com as
**dependências** entre eles.

> **A Fase 1 publicava outros dois campos nesta tabela**, `sequentialRequests` e
> `parallelisableRequests`, e eles descreviam uma corrente de duas chamadas. Com
> três serviços a composição é um grafo, e os dois foram **substituídos** por
> `waves`, `requestsOnTheLongestChain` e `requestsThatCanShareAWave`. A troca
> está declarada no `$comment` do `results.json`.

**As rodadas são executadas, não declaradas.** A rodada 1 sai com
`Promise.allSettled`, de verdade, em paralelo.

**O que entra na conta de bytes:** o corpo da resposta como ele chega, em UTF-8,
e o alvo da requisição. **O que não entra:** cabeçalhos HTTP, enquadramento TCP
e absolutamente nada do medidor. A conta é conferida por uma **segunda medição
independente** — o `content-length` que o servidor declarou —, nas duas
estratégias.

### 4. Serviços que precisam estar de pé

`3` <!-- hi:results[patient-history].strategies.fan_out.servicesThatMustBeUp -->,
e o número foi **medido matando um processo de cada vez** — não contado à mão.

| processo morto | a composição falhou em |
|---|---|
| `pharmacy` <!-- hi:results[patient-history].serviceOutage.outages[0].killed --> | `pharmacy` <!-- hi:results[patient-history].serviceOutage.outages[0].failedAtService --> |
| `laboratory` <!-- hi:results[patient-history].serviceOutage.outages[1].killed --> | `laboratory` <!-- hi:results[patient-history].serviceOutage.outages[1].failedAtService --> |
| `ehr` <!-- hi:results[patient-history].serviceOutage.outages[2].killed --> | `ehr` <!-- hi:results[patient-history].serviceOutage.outages[2].failedAtService --> |

A ordem é **a inversa das rodadas**, e ela é obrigatória: morto o Laboratório, a
rodada 1 já falha e a chamada à Farmácia nunca sai. E a segunda coluna é o que
faz o número significar alguma coisa — não basta a composição ter falhado três
vezes, ela tem de ter falhado **no serviço que morreu**.

É a amplificação de falha: a disponibilidade da resposta é o produto da
disponibilidade dos serviços que ela atravessa.

E ele aparece até onde ninguém espera: **a faxina do banco de demonstração custa
`5` <!-- hi:results[patient-history].fixture.resetConnectionsRequired -->
conexões**, uma por role. Eram duas na Fase 1, três na Fase 2, quatro na Fase 3
— e o modelo de leitura, que resolve o custo da leitura, **não resolve este**:
ele é mais um schema.

---

## O lado da solução: as três evidências

### 5. A mesma pergunta, uma requisição, uma leitura

| | |
|---|---|
| Requisições | `1` <!-- hi:results[patient-history].strategies.read_model.requests --> |
| Rodadas | `1` <!-- hi:results[patient-history].strategies.read_model.waves --> |
| Leituras no Postgres | `1` <!-- hi:results[patient-history].strategies.read_model.readsToAnswer --> |
| Bytes de resposta | `363` <!-- hi:results[patient-history].strategies.read_model.responseBytes.total --> |

**O número de leituras é CONTADO, não afirmado.** O pool do processo do modelo
de leitura é aberto com um observador que o Kysely chama a cada consulta
executada; o medidor lê o contador antes e depois da chamada e publica a
diferença. Contá-lo dentro do código da consulta contaria o que o autor acha que
aconteceu. **O gerador recusa publicar se o número não for 1.**

**`waves: 1` aqui significa outra coisa que `waves: 2` lá.** No fan-out a segunda
rodada existe por DEPENDÊNCIA. Aqui não há segunda chamada porque a composição
já aconteceu — ela acontece quando o evento chega, não quando a pergunta é
feita. O que o modelo de leitura move não é trabalho paralelo: é trabalho para
outro momento, e o preço desse deslocamento é a evidência seguinte.

**E a leitura rasgada desaparece**, estruturalmente: uma leitura é um
instantâneo, e não há janela entre duas leituras quando só existe uma.

### 6. O atraso, medido em eventos

Logo depois da escrita, e **antes** de o consumidor ser acionado:

| | |
|---|---|
| Eventos de atraso | `3` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.eventsBehind --> |
| Mensagens esperando na fila | `3` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.queueDepth --> |
| O modelo conhece a prescrição nova? | `false` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.knowsTheNewPrescription --> |
| O lado de escrita conhece? | `true` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.writeSideKnowsIt --> |

Depois de acionado:

| | |
|---|---|
| Acionamentos até não restar nada | `2` <!-- hi:results[patient-history].staleness.afterDrivingTheConsumer.drives --> |
| Eventos aplicados | `3` <!-- hi:results[patient-history].staleness.afterDrivingTheConsumer.eventsApplied --> |
| Eventos de atraso | `0` <!-- hi:results[patient-history].staleness.afterDrivingTheConsumer.eventsBehind --> |
| Concorda com a consulta privilegiada? | `true` <!-- hi:results[patient-history].staleness.afterDrivingTheConsumer.agreesWithThePrivilegedQuery --> |

**A unidade é o EVENTO, nunca o milissegundo.** É a mesma manobra de "O problema
do tempo": quando a pergunta é temporal, a unidade é discreta. `eventsBehind` é
profundidade de fila mais a distância entre a cabeça do journal e a posição
aplicada — duas contagens.

**O gerador recusa publicar se o atraso for zero antes de acionar.** Um CQRS cuja
leitura está sempre fresca é um CQRS que está sendo atualizado dentro da escrita,
e provar que a inconsistência EXISTE é tão obrigatório quanto provar que ela
converge. São quatro condições de recusa, e uma delas é justamente que o atraso
apareça na RESPOSTA e não só num contador.

> **O achado que não estava no enunciado.** A resposta atrasada é um estado que
> o banco **teve**
> (`true` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.staleAnswerIsAStateTheDatabaseHeld -->).
> O fan-out, no mesmo instante, devolve uma combinação que o banco **nunca
> teve**. As duas estratégias erram de formas diferentes: *atrasada e
> consistente* contra *fresca e rasgada*. Nenhuma das duas é "a certa" — o que
> muda é qual erro o sistema prefere.

**O que esta conta NÃO vê:** um fato ainda parado no outbox de um serviço,
gravado pela aplicação e não publicado pelo relay, também é atraso — e
`readmodel_app` não alcança schema de serviço nenhum para enxergá-lo. É a
fronteira do repositório aparecendo dentro da própria medição do atraso.

### 7. O reprocessamento — sem ele, CQRS é cache

A projeção é esvaziada e reconstruída do journal **pela mesma função** que
aplica um evento vindo do broker.

| | |
|---|---|
| Linhas antes | `7` <!-- hi:results[patient-history].reprocessing.rowsBefore --> |
| Linhas **depois do esvaziamento** | `0` <!-- hi:results[patient-history].reprocessing.rowsAfterClear --> |
| Linhas depois da reaplicação | `6` <!-- hi:results[patient-history].reprocessing.rowsAfterReplay --> |
| Entradas do journal reaplicadas | `9` <!-- hi:results[patient-history].reprocessing.journalEntriesReplayed --> |
| A linha envenenada sobreviveu? | `false` <!-- hi:results[patient-history].reprocessing.poisonRow.survivedTheRebuild --> |
| O resultado é idêntico? | `true` <!-- hi:results[patient-history].reprocessing.identical --> |

**A segunda linha é a que separa a prova do teatro.** A projeção é idempotente:
um reprocessamento que reaplicasse por cima das linhas que nunca apagou
devolveria o mesmo resultado **sem nunca ter reconstruído nada**. O zero é
medido dentro da transação de reconstrução, entre o `DELETE` e a reaplicação.

**A linha envenenada é a outra metade da defesa.** Ela é escrita direto na tabela
de resposta, nenhuma entrada do journal pode produzi-la, e ela tem de sumir. É
por isso que as linhas caem de 7 para 6: a sétima era ela.

---

## O que este artefato NÃO diz

- **Não mede tempo.** Nenhum milissegundo entra aqui. As unidades são discretas:
  requisições, rodadas, bytes, serviços, conexões, **eventos**. Latência é outro
  artefato e outra conclusão, e ele não existe neste repositório.
- **Rodada não é latência.** "Duas rodadas" é uma afirmação sobre DEPENDÊNCIA —
  o que precisa esperar o quê —, não sobre quanto tempo cada rodada leva. E "uma
  rodada" do outro lado também não é: ela diz que não há nada esperando, não que
  a resposta chega antes.
- **Os bytes das duas colunas não são comparáveis.** Ver a tabela do topo. O que
  é comparável é requisições, rodadas, serviços de pé e leituras.
- **Não diz que o modelo de leitura é mais rápido.** Uma leitura contra três
  requisições é uma CONTAGEM. Nenhum número deste arquivo sustenta uma
  afirmação de velocidade.
- **O modelo de leitura NÃO elimina a dependência de ordem do lado de escrita.**
  A projeção precisa ver `prescription.created` antes de `dispensation.confirmed`,
  porque para criar a linha é preciso o paciente — e a Farmácia não sabe o que é
  um paciente. É a MESMA ausência que faz o fan-out ter duas rodadas. O que o
  CQRS compra é pagá-la uma vez, no lado de escrita, em vez de a cada leitura.
- **O reprocessamento não prova que o journal pode ser perdido.** Ele é a cópia
  que o lado de leitura tem dos fatos; reconstruir sem ele exigiria que os três
  serviços republicassem, e nada aqui faz isso. Declarado, não testado.
- **Não prova nada sobre saga nem sobre compensação.** Isso é o outro artefato,
  [`benchmark/saga-debuggability/`](../saga-debuggability/).
- **Não é um teste de carga.** Um paciente, duas prescrições, dois exames, um
  cliente.
- **O GraphQL e o WebSocket do Laboratório não entram nesta conta.** O fan-out é
  REST contra os três serviços de propósito, e misturar transportes tornaria os
  bytes incomparáveis.

---

## Determinismo

Duas execuções produzem `results.json` **byte a byte idêntico**, e o CI guarda
isso: ele regenera o arquivo e roda `git diff --exit-code`.

O que torna isso verdade:

1. **Cada fase começa do mesmo estado.** `resetToSeed` devolve o banco ao ponto
   em que as migrations o deixaram, inclusive as sequências e a posição aplicada
   da projeção, e as filas são esvaziadas.
2. **Identificador vem de sequência**, nunca de sorteio.
3. **Nenhuma resposta medida carrega instante.**
4. **O relógio dos serviços é fixo** durante a medição, por injeção.
5. **A topologia do benchmark tem prefixo próprio** (`benchmark.`). Sem isso, a
   cópia dos serviços que o `docker compose` sobe e a que o medidor sobe
   disputariam a mesma fila durável.
6. **A ordem de `calls` é a declarada, não a de chegada.**
7. **A projeção é acionada por CHAMADA, nunca por temporizador.** É isso que
   permite medir o atraso antes e depois com a certeza de que nada aconteceu no
   meio — e um consumidor permanente faria a prova da inconsistência virar uma
   corrida.

---

## Onde está a solução

**Aqui, na segunda coluna** — e o problema continua na primeira.
[`docs/adr-005-cqrs.md`](../../docs/adr-005-cqrs.md) registra a decisão e o
preço dela: atraso, reprocessamento, duplicação de dado, mais um schema e uma
dependência de ordem que ele não elimina.
