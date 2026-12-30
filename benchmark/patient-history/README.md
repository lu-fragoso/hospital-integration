# O custo da autonomia de dados — histórico do paciente

> **Este é o custo; nada neste repositório o resolve ainda.**

Este diretório mede o preço de uma decisão que o repositório já tomou:
*Database per Service*. Cada serviço tem o seu schema e o seu role, e nenhum
alcança o do outro. A autonomia é real — e a conta chega na primeira pergunta
que atravessa a fronteira.

A pergunta é o histórico completo de um paciente: **todas as prescrições dele
e, para cada uma, se a Farmácia dispensou; e todos os exames dele e, para cada
um, se o Laboratório laudou**. Era uma consulta. Não é mais.

O CQRS, que é a resposta, chega na **Fase 4**. Este artefato é commitado na
**Fase 1**, e `git log --follow benchmark/patient-history/` prova a ordem. Até
lá o problema fica publicado sem solução, e isto está escrito de propósito.

> **A Fase 3 trouxe o Laboratório, e todo número daqui se moveu.** A pergunta
> ficou maior, `servicesThatMustBeUp` subiu, a consulta negada atravessa três
> schemas e a faxina do banco custa mais uma conexão. E a FORMA do problema
> mudou: ver a seção 3.

---

## Como rodar

```bash
docker compose up -d --wait     # Postgres e RabbitMQ
yarn db:migrate
yarn benchmark:patient-history
```

O gerador **sobe os três serviços ele mesmo**, como processos filhos, em portas
próprias (4910, 4920/4921, 4930/4932/4933) para poder rodar com o
`docker compose` de pé.

> **Ele reinicia o banco.** Cada fase da medição começa devolvendo o Postgres
> ao estado em que as migrations o deixaram — inclusive as sequências — e
> esvaziando as filas da saga. É o que torna duas execuções idênticas, e é o
> motivo pelo qual ele não deve ser apontado para dados que importem.

---

## As quatro evidências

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
locale e versão do servidor, e um artefato que o pinasse quebraria numa máquina
que fala outra língua. O que o teste assere e o que o artefato grava é o código.

E há o **controle**, que é o que transforma a recusa em evidência: a mesmíssima
consulta, rodada por um papel autorizado a atravessar os três schemas, devolve
`4` <!-- hi:results[patient-history].deniedJoin.control.rows --> linhas. A
consulta é legítima, os dados estão lá, e o que a impede é permissão.

> **É um `UNION ALL` e não um `JOIN` de três tabelas**, e a diferença não é
> estilo. Prescrições e exames são duas listas independentes do mesmo paciente;
> juntá-las por `JOIN` produziria o produto cartesiano — duas prescrições e
> dois exames virariam quatro linhas que não existem.

### 2. A leitura rasgada

O fan-out faz leituras em duas rodadas e **não existe transação que cubra as
duas**. Uma escrita que caia entre elas aparece no resultado pela metade.

Aqui ela cai ali **por barreira explícita, não por corrida**: o medidor segura
a segunda rodada, executa a escrita inteira, e só então continua. Uma
demonstração que dependa de ganhar uma corrida é uma demonstração que algumas
vezes não acontece — e um artefato versionado que dependesse disso não
regeneraria idêntico.

O que o fan-out reporta:

| | prescrição | dispensação |
|---|---|---|
| o banco **antes** da escrita | `pending` | nenhuma |
| o banco **depois** da escrita | `fulfilled` | `DSP-00001` |
| **o que o fan-out devolveu** | `pending` | `DSP-00001` |

A última linha **não é nenhum dos dois estados**. É uma combinação que o banco
nunca teve, em instante nenhum, e é isso que "leitura rasgada" significa.

O **controle** está no mesmo arquivo: o mesmo fan-out, sem escrita entre as
rodadas, devolve `fulfilled` com a sua dispensação. Sem ele, o rasgo poderia
ser um defeito da composição em vez do interleaving.

### 3. Requisições, rodadas e bytes — e aqui a Fase 3 mudou a forma do problema

Contados contra os três serviços **de pé**, em processos separados, falando por
socket.

| | |
|---|---|
| Requisições | `3` <!-- hi:results[patient-history].strategies.fan_out.requests --> |
| Rodadas | `2` <!-- hi:results[patient-history].strategies.fan_out.waves --> |
| Requisições na corrente mais longa | `2` <!-- hi:results[patient-history].strategies.fan_out.requestsOnTheLongestChain --> |
| Requisições que podem sair juntas | `2` <!-- hi:results[patient-history].strategies.fan_out.requestsThatCanShareAWave --> |
| Bytes de resposta, Prontuário | `684` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.ehr --> |
| Bytes de resposta, Laboratório | `283` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.laboratory --> |
| Bytes de resposta, Farmácia | `107` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.pharmacy --> |
| Bytes de resposta, total | `1074` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.total --> |
| Bytes de alvo de requisição | `108` <!-- hi:results[patient-history].strategies.fan_out.requestTargetBytes.total --> |

**O terceiro serviço acrescentou uma requisição e NÃO acrescentou uma rodada.**
Com dois serviços o fan-out era uma corrente: a Farmácia não tem o conceito de
paciente, então a lista de identificadores de prescrição só podia vir do
Prontuário, e a segunda chamada não podia começar antes de a primeira
responder. O Laboratório **tem** o conceito de paciente — um exame é pedido
*para* um paciente —, e por isso a chamada a ele não espera ninguém.

```
rodada 1:  ehr  ‖  laboratory
rodada 2:  pharmacy
```

Isso é mais interessante do que o contrário, e vale dizer por quê: o custo do
fan-out tem **duas dimensões que crescem por motivos diferentes**. O número de
chamadas cresce com os serviços; a profundidade cresce com as **dependências**
entre eles. E o que machuca — `servicesThatMustBeUp` — cresce com os serviços.

> **A Fase 1 publicava outros dois campos nesta tabela**, `sequentialRequests` e
> `parallelisableRequests`, e eles descreviam uma corrente de duas chamadas.
> Com três serviços a composição é um grafo, e os dois foram **substituídos**
> por `waves`, `requestsOnTheLongestChain` e `requestsThatCanShareAWave`. A
> troca está declarada no `$comment` do `results.json`: mudar o significado de
> um campo mantendo o nome é a forma mais silenciosa de um artefato passar a
> mentir.

**As rodadas são executadas, não declaradas.** A rodada 1 sai com
`Promise.allSettled`, de verdade, em paralelo. Um artefato que afirmasse
"paralelizável" sobre um código que chama em sequência estaria publicando uma
propriedade que ninguém exerce.

**O que entra na conta de bytes:** o corpo da resposta como ele chega, em UTF-8,
e o alvo da requisição (caminho mais query), que é onde a lista de
identificadores viaja. **O que não entra:** cabeçalhos HTTP, enquadramento TCP e
absolutamente nada do medidor. A conta é conferida por uma **segunda medição
independente** — cada chamada também guarda o `content-length` que o servidor
declarou, e o teste assere que os dois números batem em todas elas.

### 4. Serviços que precisam estar de pé

`3` <!-- hi:results[patient-history].strategies.fan_out.servicesThatMustBeUp -->,
e o número foi **medido matando um processo de cada vez** — não contado à mão a
partir da lista de serviços. Com os três de pé a composição responde; com
qualquer um deles morto ela falha com
`ECONNREFUSED` <!-- hi:results[patient-history].serviceOutage.outages[0].errorCode -->,
**no serviço que morreu**.

| processo morto | a composição falhou em |
|---|---|
| `pharmacy` <!-- hi:results[patient-history].serviceOutage.outages[0].killed --> | `pharmacy` <!-- hi:results[patient-history].serviceOutage.outages[0].failedAtService --> |
| `laboratory` <!-- hi:results[patient-history].serviceOutage.outages[1].killed --> | `laboratory` <!-- hi:results[patient-history].serviceOutage.outages[1].failedAtService --> |
| `ehr` <!-- hi:results[patient-history].serviceOutage.outages[2].killed --> | `ehr` <!-- hi:results[patient-history].serviceOutage.outages[2].failedAtService --> |

A ordem é **a inversa das rodadas**, e ela é obrigatória: morto o Laboratório,
a rodada 1 já falha e a chamada à Farmácia nunca sai — a queda da Farmácia
deixaria de ser observável. E a segunda coluna é o que faz o número significar
alguma coisa: não basta a composição ter falhado três vezes, ela tem de ter
falhado **no serviço que morreu**. Três falhas no mesmo lugar também contariam
três.

É a amplificação de falha: a disponibilidade da resposta é o produto da
disponibilidade dos serviços que ela atravessa, e cada serviço novo que entra no
histórico multiplica mais um termo. Eram dois na Fase 1; são três agora, e a
previsão que o README da Fase 1 fazia — *"quando o Laboratório chegar, este
número vira três"* — foi cumprida pela medição, não pela edição do texto.

E ele aparece até onde ninguém espera: **a faxina do banco de demonstração
custa `4` <!-- hi:results[patient-history].fixture.resetConnectionsRequired -->
conexões**, uma por role, porque não existe conexão que alcance dois schemas.
Eram duas na Fase 1 e três na Fase 2; cada fronteira nova é mais uma conexão em
tudo o que precisa atravessar o sistema inteiro.

---

## O que este artefato NÃO diz

- **Não mede tempo.** Nenhum milissegundo entra aqui. As unidades são
  discretas: requisições, rodadas, bytes, serviços, conexões. Latência é outro
  artefato e outra conclusão, e ele não existe neste repositório.
- **Rodada não é latência.** "Duas rodadas" é uma afirmação sobre
  DEPENDÊNCIA — o que precisa esperar o quê —, não sobre quanto tempo cada
  rodada leva. Duas chamadas que podem sair juntas podem perfeitamente ser a
  parte lenta.
- **Não compara duas estratégias**, porque só existe uma. A coluna do modelo de
  leitura chega na Fase 4, e o fan-out **não é apagado** quando ela chegar: as
  duas ficam lado a lado neste mesmo arquivo, para sempre, e quem chegar no fim
  ainda consegue rodar o problema.
- **Não prova nada sobre saga nem sobre compensação.** O caminho para a frente
  que o medidor exercita não tem compensação, não tem injeção de falha e não lê
  log de saga. Isso é o outro artefato,
  [`benchmark/saga-debuggability/`](../saga-debuggability/).
- **Não é um teste de carga.** Um paciente, duas prescrições, dois exames, um
  cliente.
- **O GraphQL e o WebSocket do Laboratório não entram nesta conta.** O fan-out
  é REST contra os três serviços de propósito — é a mesma metodologia do
  benchmark de idas e voltas do repositório irmão, e misturar transportes aqui
  tornaria os bytes incomparáveis. A visão composta por GraphQL responde a
  **outra** pergunta, sobre um exame, e a citação dela está no README da raiz.

---

## Determinismo

Duas execuções produzem `results.json` **byte a byte idêntico**, e o CI guarda
isso: ele regenera o arquivo e roda `git diff --exit-code`.

O que torna isso verdade:

1. **Cada fase começa do mesmo estado.** `resetToSeed` devolve o banco ao ponto
   em que as migrations o deixaram, inclusive as sequências, e as filas da saga
   são esvaziadas.
2. **Identificador vem de sequência**, nunca de sorteio.
3. **Nenhuma resposta medida carrega instante.** As leituras devolvem
   identificadores, estados e dias de calendário.
4. **O relógio dos serviços é fixo** durante a medição, por injeção. Não é
   necessário hoje — nenhum instante chega ao arquivo —, e está lá para que o
   dia em que um campo de instante aparecer numa resposta não comece a oscilar
   em silêncio.
5. **A fila do benchmark tem prefixo próprio** (`benchmark.`). Sem isso, a cópia
   dos serviços que o `docker compose` sobe e a que o medidor sobe disputariam
   a mesma fila durável. Isto não foi previsto: foi **encontrado**, numa
   execução em que dois eventos trocaram de ordem porque uma instância
   esquecida do Prontuário ainda consumia a fila.
6. **A ordem de `calls` é a declarada, não a de chegada.** Com a rodada 1 em
   paralelo, qual das duas respostas chega primeiro é do sistema operacional —
   e um artefato versionado que dependesse disso oscilaria.

---

## Onde está a solução

Em lugar nenhum deste repositório, hoje. **Este é o custo; nada neste
repositório o resolve ainda.** O modelo de leitura alimentado por eventos chega
na Fase 4, e quando chegar, este arquivo ganha a segunda coluna — incluindo a
coluna honesta do outro lado, o **atraso do modelo de leitura medido em eventos
pendentes**, porque um CQRS cuja leitura está sempre fresca é um CQRS que está
sendo atualizado dentro da escrita.
