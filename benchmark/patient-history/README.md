# O custo da autonomia de dados — histórico do paciente

> **Este é o custo; nada neste repositório o resolve ainda.**

Este diretório mede o preço de uma decisão que o repositório já tomou:
*Database per Service*. Cada serviço tem o seu schema e o seu role, e nenhum
alcança o do outro. A autonomia é real — e a conta chega na primeira pergunta
que atravessa a fronteira.

A pergunta é o histórico completo de um paciente: **todas as prescrições dele
e, para cada uma, se a Farmácia dispensou**. Era um `JOIN`. Não é mais.

O CQRS, que é a resposta, chega na **Fase 4**. Este artefato é commitado na
**Fase 1**, e `git log --follow benchmark/patient-history/` prova a ordem. Até
lá o problema fica publicado sem solução, e isto está escrito de propósito.

---

## Como rodar

```bash
docker compose up -d --wait     # Postgres e RabbitMQ
yarn db:migrate
yarn benchmark:patient-history
```

O gerador **sobe os dois serviços ele mesmo**, como processos filhos, em portas
próprias (4910, 4920, 4921) para poder rodar com o `docker compose` de pé.

> **Ele reinicia o banco.** Cada fase da medição começa devolvendo o Postgres
> ao estado em que as migrations o deixaram — inclusive as sequências — e
> esvaziando a fila do Prontuário. É o que torna duas execuções idênticas, e é
> o motivo pelo qual ele não deve ser apontado para dados que importem.

---

## As quatro evidências

### 1. O `JOIN` não roda

Não é "ficou mais difícil". Conectado como `ehr_app`, a consulta que responderia
a pergunta é **recusada pelo Postgres** com o SQLSTATE
`42501` <!-- hi:results[patient-history].deniedJoin.sqlstate -->, e a recusa é
gravada dentro do `results.json` — não apenas num teste.

A **mensagem** do erro não entra no arquivo, e isso é decisão: o texto muda com
locale e versão do servidor, e um artefato que o pinasse quebraria numa máquina
que fala outra língua. O que o teste assere e o que o artefato grava é o código.

E há o **controle**, que é o que transforma a recusa em evidência: a mesmíssima
consulta, rodada por um papel autorizado a atravessar os dois schemas, devolve
`2` <!-- hi:results[patient-history].deniedJoin.control.rows --> linhas. A
consulta é legítima, os dados estão lá, e o que a impede é permissão.

### 2. A leitura rasgada

O fan-out faz duas leituras e **não existe transação que cubra as duas**. Uma
escrita que caia entre elas aparece no resultado pela metade.

Aqui ela cai ali **por barreira explícita, não por corrida**: o medidor segura
a segunda leitura, executa a escrita inteira, e só então continua. Uma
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

O **controle** está no mesmo arquivo: o mesmo fan-out, sem escrita entre as duas
leituras, devolve `fulfilled` com a sua dispensação. Sem ele, o rasgo poderia
ser um defeito da composição em vez do interleaving.

### 3. Requisições e bytes

Contados contra os dois serviços **de pé**, em processos separados, falando por
socket.

| | |
|---|---|
| Requisições | `2` <!-- hi:results[patient-history].strategies.fan_out.requests --> |
| Delas, sequenciais | `2` <!-- hi:results[patient-history].strategies.fan_out.sequentialRequests --> |
| Delas, paralelizáveis | `0` <!-- hi:results[patient-history].strategies.fan_out.parallelisableRequests --> |
| Bytes de resposta, Prontuário | `684` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.ehr --> |
| Bytes de resposta, Farmácia | `107` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.pharmacy --> |
| Bytes de resposta, total | `791` <!-- hi:results[patient-history].strategies.fan_out.responseBytes.total --> |
| Bytes de alvo de requisição | `84` <!-- hi:results[patient-history].strategies.fan_out.requestTargetBytes.total --> |

**Nenhuma das duas requisições é paralelizável, e essa é a descoberta.** A
Farmácia não tem o conceito de paciente: ela só aceita uma lista de
identificadores de prescrição, e essa lista só o Prontuário tem. A segunda
chamada não pode começar antes de a primeira responder. Não é latência de rede
— é a forma do problema depois que os dados ficaram autônomos.

**O que entra na conta de bytes:** o corpo da resposta como ele chega, em UTF-8,
e o alvo da requisição (caminho mais query), que é onde a lista de
identificadores viaja. **O que não entra:** cabeçalhos HTTP, enquadramento TCP e
absolutamente nada do medidor. A conta é conferida por uma **segunda medição
independente** — cada chamada também guarda o `content-length` que o servidor
declarou, e o teste assere que os dois números batem em todas elas.

### 4. Serviços que precisam estar de pé

`2` <!-- hi:results[patient-history].strategies.fan_out.servicesThatMustBeUp -->,
e o número foi **medido derrubando um**. Com os dois de pé a composição
responde; com o processo da Farmácia morto ela falha com
`ECONNREFUSED` <!-- hi:results[patient-history].serviceOutage.withThePharmacyDown.errorCode -->.

É a amplificação de falha: a disponibilidade da resposta é o produto da
disponibilidade dos serviços que ela atravessa, e cada serviço novo que entrar
no histórico multiplica mais um termo. Quando o Laboratório chegar (Fase 3),
este número vira três.

E ele aparece até onde ninguém espera: **a faxina do banco de demonstração
custa `3` <!-- hi:results[patient-history].fixture.resetConnectionsRequired -->
conexões**, uma por role, porque não existe conexão que alcance dois schemas.
Eram duas na Fase 1; o número subiu porque a Fase 2 acrescentou o schema do
mediador da saga — cada fronteira nova é mais uma conexão em tudo o que
precisa atravessar o sistema inteiro.

---

## O que este artefato NÃO diz

- **Não mede tempo.** Nenhum milissegundo entra aqui. As unidades são
  discretas: requisições, bytes, serviços, conexões. Latência é outro artefato
  e outra conclusão, e ele não existe neste repositório.
- **Não compara duas estratégias**, porque só existe uma. A coluna do modelo de
  leitura chega na Fase 4, e o fan-out **não é apagado** quando ela chegar: as
  duas ficam lado a lado neste mesmo arquivo, para sempre, e quem chegar no fim
  ainda consegue rodar o problema.
- **Não prova nada sobre saga nem sobre compensação.** Não há saga neste
  repositório. O caminho para a frente que o medidor exercita não tem
  compensação, não tem log de saga e não tem injeção de falha.
- **Não é um teste de carga.** Um paciente, duas prescrições, um cliente.

---

## Determinismo

Duas execuções produzem `results.json` **byte a byte idêntico**, e o CI guarda
isso: ele regenera o arquivo e roda `git diff --exit-code`.

O que torna isso verdade:

1. **Cada fase começa do mesmo estado.** `resetToSeed` devolve o banco ao ponto
   em que as migrations o deixaram, inclusive as sequências, e a fila do
   Prontuário é esvaziada.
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

---

## Onde está a solução

Em lugar nenhum deste repositório, hoje. **Este é o custo; nada neste
repositório o resolve ainda.** O modelo de leitura alimentado por eventos chega
na Fase 4, e quando chegar, este arquivo ganha a segunda coluna — incluindo a
coluna honesta do outro lado, o **atraso do modelo de leitura medido em eventos
pendentes**, porque um CQRS cuja leitura está sempre fresca é um CQRS que está
sendo atualizado dentro da escrita.
