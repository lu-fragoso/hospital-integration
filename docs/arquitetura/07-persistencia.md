# Passo 7 — Persistência

> **REESCRITO E FECHADO NA FASE 3.** A Fase 2 trouxe o schema `saga` e a
> tabela `saga_log` nos três schemas; a Fase 3 encheu o schema `laboratory`,
> que existia vazio desde a Fase 0. Os dois acréscimos estão descritos abaixo,
> nas seções "O que a Fase 2 acrescentou" e "O que a Fase 3 acrescentou". O
> passo reabre de novo na Fase 4, com o schema `readmodel`.

**Situação: pronto — reabre na Fase 4.** O schema `readmodel` existe vazio
desde a Fase 0 e só ganha tabelas quando o CQRS chegar; quando isso acontecer,
este passo é reaberto.

---

## A distinção lógico × físico, e o preço dela

**Logicamente** separados: um schema por serviço, um role por serviço, nenhuma
concessão cruzada. **Fisicamente**: uma instância Postgres.

É **convenção** de arquitetura apoiada no material da disciplina — "saber
diferenciar a visão lógica da visão física é importante na arquitetura de
microsserviços para evitar complexidade acidental na infraestrutura de dados" —
e está registrada como `convention` em `docs/traceability.json`, sem citar
medição nenhuma, porque não há medição que a sustente.

**O preço, dito por extenso porque um leitor atento o nota:** uma instância é um
**domínio de falha compartilhado**. O banco cair derruba os três serviços e o
mediador de uma vez — e o número subiu desde a Fase 1 sem nada na decisão ter
mudado, o que
enfraquece o condutor "confiabilidade" do próprio README. A separação física
fica modelada no passo 6, com o gatilho nominal que a justificaria — escala
independente, RPO/RTO diferentes por serviço, exigência regulatória de
residência de dados, ou contenção medida em nível de instância.

---

## O que impõe a fronteira: ausência de `GRANT`, não convenção

```
ehr_app         dono de ehr          USAGE em audit       NADA em pharmacy, laboratory, saga
pharmacy_app    dono de pharmacy     USAGE em audit       NADA em ehr, laboratory, saga
laboratory_app  dono de laboratory   USAGE em audit       NADA em ehr, pharmacy, saga
saga_app        dono de saga         USAGE em audit       NADA em ehr, pharmacy, laboratory
readmodel_app   dono de readmodel    USAGE em audit       —
audit_owner     dono de audit        —                    não é um serviço
```

Não há nada para "desligar": é a **ausência** de um `GRANT` que produz a
negação. Os `REVOKE ... FROM PUBLIC` da migration 000 existem porque `PUBLIC` é
o caminho pelo qual uma concessão aparece sem ninguém ter escrito uma.

O `search_path` por role é parte do mecanismo e não conveniência: `ALTER ROLE
ehr_app SET search_path = ehr, public` faz uma consulta não qualificada cair no
schema do próprio serviço. É também o que permite a `packages/messaging`
escrever no outbox dos dois serviços com **um SQL só**, sem saber em qual
schema está.

**A evidência é executável e tem controle.** `yarn evidence:denied-join`
conecta como `ehr_app`, mostra a identidade da conexão, lê o próprio schema, e
tenta o `JOIN` que qualquer um escreveria num banco monolítico. O Postgres
recusa com `42501`. E a última linha é a que fecha o argumento: a mesma consulta,
por um papel que pode atravessar, devolve as linhas.

---

## As migrations: uma conexão por arquivo, como o role que o arquivo declara

Catorze arquivos, cada um com um cabeçalho `-- apply-as: <role>`, aplicados por um
runner próprio de ~150 linhas. O critério foi declarado antes do código: aplicar
cada migration **como um role diferente**, e nem `node-pg-migrate` nem `umzug`
expõem isso sem reescrever a parte que importa. O custo está declarado: sem
`down`, sem geração automática.

| Arquivo | Aplicada por | O que faz |
|---|---|---|
| `000-bootstrap-roles-and-schemas.sql` | `admin` | roles, schemas, `search_path`, os `REVOKE ... FROM PUBLIC` |
| `001-ehr-core-tables.sql` | `ehr_app` | pacientes e prescrições, mínimo, para a evidência da §7.3 |
| `002-pharmacy-core-tables.sql` | `pharmacy_app` | itens de estoque |
| `003-audit-append-only.sql` | `audit_owner` | trilha de acesso, `GRANT` **antes** do `REVOKE`, `ALTER DEFAULT PRIVILEGES` |
| `004-audit-decision-log.sql` | `audit_owner` | uma tabela **sem nenhum `GRANT`**, para exercitar a escolha acima |
| `005-ehr-prescription-schema.sql` | `ehr_app` | o esquema de prescrição de verdade e os fatos clínicos |
| `006-ehr-messaging.sql` | `ehr_app` | outbox e inbox do Prontuário |
| `007-pharmacy-fulfilment.sql` | `pharmacy_app` | reserva, dispensação, e o estoque insuficiente da Fase 2 |
| `008-pharmacy-messaging.sql` | `pharmacy_app` | outbox e inbox da Farmácia |
| `009-saga-role-and-schema.sql` | `admin` | o role e o schema do mediador — o segundo e último arquivo de superusuário |
| `010-ehr-saga-log.sql` | `ehr_app` | o fragmento de log de saga do Prontuário |
| `011-pharmacy-saga-log-and-compensation.sql` | `pharmacy_app` | o fragmento da Farmácia e o estado que a compensação desfaz |
| `012-saga-orchestration-log.sql` | `saga_app` | o log inteiro do mediador |
| `013-laboratory-exams-and-reports.sql` | `laboratory_app` | painéis, analitos, exames, laudos e medições |

O ledger do que já foi aplicado vive num schema próprio, escrito pelo `admin`, e
**nenhum role de aplicação o alcança**: se o `ehr_app` pudesse editá-lo, ele
poderia fazer uma migration aplicada parecer pendente, e o mecanismo que cria a
fronteira passaria a ser modificável por quem a fronteira restringe.

---

## O esquema de prescrição, e a cópia por valor

`ehr.prescription_items` grava os limites clínicos **na linha** —
`active_ingredient`, `controlled`, `max_daily_dose`, `max_duration_days` — e não
os relê de `ehr.medications` na leitura. É o que `PrescribedMedication` é no
domínio portado: a cópia feita na emissão.

Sem ela, um medicamento que mude de limite amanhã faria uma receita emitida
ontem ser **recusada ao ser lida** — a leitura reescreveria o passado. É também
por isso que `reconstitute` no agregado reavalia R3 e R5 (contra os limites
gravados) e **não** reavalia R1, R2 e R4 (que dependem do contexto de hoje).

`ehr.prescriptions.dispensation_id` aponta para a Farmácia e **não tem chave
estrangeira**: não pode ter. A tabela referida está noutro schema, sob outro
role, que `ehr_app` não enxerga. **A integridade referencial entre serviços
deixa de ser do banco** — é a forma mais concreta do custo que a §7.3
demonstra, e ela está numa coluna, não num parágrafo.

O que o banco ainda impõe, porque é intra-serviço:
`CHECK ((status = 'fulfilled') = (dispensation_id IS NOT NULL))`. O estado do
fluxo não é convenção da aplicação; uma gravação fora de ordem para no banco.

---

## O estoque: prateleira e promessa são duas colunas

`quantity` é o que está na prateleira; `reserved` é o que já está prometido e
ainda não saiu. Disponível é a diferença.

Sem as duas, reservar teria de baixar o estoque — e aí **reserva e dispensação
seriam a mesma operação**, S2 e S3 colapsariam, e a compensação
`ReleaseReservation` da Fase 2 não teria o que desfazer.

`CHECK (reserved <= quantity)` torna "não se reserva o que não existe" uma
restrição do **banco**. A guarda da aplicação está na cláusula `WHERE` de uma
atualização que decide e muda na mesma instrução; esta restrição é a rede
embaixo dela, e um teste a exercita.

---

## Outbox e inbox: por que no schema do serviço

Um outbox transacional só é transacional se a linha do evento e a linha de
estado forem gravadas **na mesma transação**. Transação é por conexão, e cada
serviço conecta como o seu próprio role, que não alcança o schema do outro. Um
outbox compartilhado exigiria uma concessão cruzada — isto é, desfazer
exatamente a fronteira que o repositório existe para impor.

A consequência é DDL duplicado entre as migrations 006 e 008, porque cada uma é
aplicada por um dono diferente. O que impede as duas definições de derivarem é
um teste que lê o catálogo do Postgres e compara as colunas das duas tabelas uma
a uma: `packages/messaging` escreve nos dois com o **mesmo SQL não qualificado**,
então uma coluna a mais de um lado seria um pacote que funciona num serviço e
quebra no outro.

A chave do inbox é `(consumer, message_id)` e não `message_id` sozinho: dois
consumidores dentro do mesmo serviço precisam **cada um** ver a mensagem uma
vez.

---

## Determinismo: nenhum relógio e nenhum sorteio no dado de domínio

**Nenhuma coluna de tabela de domínio tem `DEFAULT now()`.** O instante vem do
`Clock` injetado. Com o relógio dentro do banco, nenhum teste consegue pinar uma
ordem e nenhum `results.json` que leia daqui é estável entre duas execuções — e
o CI guarda esse arquivo com `git diff --exit-code`.

A **exceção declarada** é o schema `audit`, que usa o relógio real porque uma
auditoria com relógio de teste não é auditoria; em troca, nenhum campo de
auditoria entra em artefato versionado. O ledger de migrations é a outra, e pelo
mesmo motivo: metadado operacional.

**Identidade vem de sequência**, nunca de UUID aleatório: `PRE-00003`,
`SAGA-00003`, `RSV-00001`, `DSP-00001`, `EVT-EHR-00001`. O custo está declarado
no agregado portado e exercido por teste: `nextval` não volta atrás num
`ROLLBACK`, então **uma emissão recusada consome um número e deixa um buraco na
sequência**.

Dois tipos do driver foram decididos em vez de aceitos:

- `date` volta como **texto**. O parser padrão do `pg` devolveria um `Date` à
  meia-noite local, e a data de emissão de uma receita andaria com o fuso de
  quem consulta.
- `numeric` volta como **texto**. Decimal exato convertido para binário dentro
  do driver, para toda coluna numérica do sistema, é trocar exatidão por
  conveniência num lugar que ninguém revisa. A conversão é explícita no
  repositório.

---

## A identidade da conexão é conferida em toda conexão

`connectAs` abre uma conexão e confere três coisas antes de devolvê-la:
`current_user`, `session_user` e a ausência de superusuário. Um teste de
permissão conectado como superusuário jamais fica vermelho.

Um **pool** abre N conexões ao longo do tempo, e uma conferência feita só na
primeira não diz nada sobre a décima. Por isso a mesma regra roda em
`onCreateConnection`, para cada conexão nova, e é aguardada: uma identidade
errada **rejeita a conexão** em vez de registrá-la num log. A regra é uma
função só, usada pelos dois caminhos — duas implementações é como uma delas
deixa de conferir `rolsuper`.

---

## O que este passo não descreve

- **O modelo de leitura.** Schema `readmodel`, projeções, atraso medido em
  eventos pendentes: Fase 4, e este passo reabre.
- **`ALTER DEFAULT PRIVILEGES` para `readmodel`.** Hoje só `audit` tem, porque é
  a única travessia de role que existe. O modelo de leitura cria a segunda.
- **A auditoria de leitura.** `audit.access_log` existe e está vazia: quem
  escreveria nela é o gateway, que ainda não existe. Passo 9.
- **Backup, retenção e particionamento.** Fora de escopo declarado — este não é
  um EHR de verdade, e o README diz isso.
- **Separação física.** Passo 6, com o gatilho nomeado. Construída: não.

---

## O que a Fase 2 acrescentou

**Um quarto schema, `saga`, com role próprio.** `saga_app` não alcança `ehr`
nem `pharmacy`, e nenhum dos dois alcança `saga`. O mediador é um serviço como
os outros do ponto de vista do banco: ele tem a sua base lógica e não enxerga
a dos vizinhos.

**A tabela `saga_log`, nos TRÊS schemas.** Ela é escrita por **quem executa o
passo**, e essa única decisão é o que produz a diferença que a §7.2 mede:

- na **orquestração**, quem executa é sempre o mediador, e o log inteiro de uma
  saga fica em `saga.saga_log` — uma conexão, um role, um lugar;
- na **coreografia**, quem executa é cada serviço, e o log fica partido entre
  `ehr.saga_log` e `pharmacy.saga_log`. Reconstruir a saga custa duas conexões
  com dois roles, **e nenhum dos dois alcança o fragmento do outro** — é a
  mesma recusa `42501` que o artefato da §7.3 publica.

A união dos dois fragmentos não existe em lugar nenhum do sistema: ela é
montada por quem está depurando. Isso não foi desenhado para a medição; é o que
"nenhum componente conhece a sequência" custa quando alguém precisa reconstruir
o que aconteceu.

**O estado que a compensação desfaz.** `pharmacy.reservations` ganhou o status
`released` e `pharmacy.dispensations` ganhou `cancelled`, e os dois são escritos
por `UPDATE` GUARDADO — condição e mutação na mesma instrução. Zero linhas
afetadas é a resposta, e significa que a guarda recusou. A restrição
`CHECK (reserved <= quantity)` de `stock_items` é onde a corrida pela última
unidade para, e ela é do BANCO: a aplicação pode ter um defeito, a restrição
não negocia.

**Nenhuma tabela nova tem `DEFAULT now()`.** O instante vem do `Clock`
injetado, como em toda tabela de domínio deste repositório, e é isso que
permite a `benchmark/saga-debuggability/results.json` regenerar byte a byte.

---

## O que a Fase 3 acrescentou

**O schema `laboratory` deixou de estar vazio.** O role e a fronteira existiam
desde a migration 000 — a Fase 0 criou a fronteira de TODOS os serviços de uma
vez, de propósito, porque criar fronteira depois significa mexer em permissão
com dado dentro. O que chegou na 013 foram as tabelas, aplicadas por
`laboratory_app`, sem pedir nenhuma concessão nova.

**Cinco tabelas, e a forma delas é a razão de o GraphQL existir.** `panels` e
`analytes` são o catálogo; `exams`, `reports` e `measurements` são o que
acontece. A visão composta de um exame desce cinco níveis — exame → painel →
analitos, exame → laudo → medições —, e é essa profundidade que uma API REST
responderia em cinco idas. É também ela que produz o N+1, e é por isso que o
serviço nasce com DataLoader em vez de ganhá-lo depois.

**`exams.patient_id` é texto e NÃO tem chave estrangeira**, pela mesma razão
que `ehr.prescriptions.dispensation_id` não tem: a tabela referida está noutro
schema, sob outro role, que `laboratory_app` não enxerga. O Postgres recusaria
a referência. A integridade entre serviços deixa de ser do banco, e isso está
numa coluna e não num parágrafo.

**E é essa coluna que muda a forma do fan-out.** O Laboratório CONHECE o
paciente; a Farmácia não. Por isso a chamada ao Laboratório não depende da
resposta do Prontuário e a chamada à Farmácia depende — três requisições em
duas rodadas, medido em `benchmark/patient-history/`.

**`reports.exam_id` é `UNIQUE`.** "Resultado pronto" é um fato que acontece uma
vez, e a unicidade é do banco: a aplicação recusa a segunda emissão com nome
(`ExamAlreadyReported`, depois de um `SELECT ... FOR UPDATE` que serializa duas
emissões simultâneas), e a restrição é a rede embaixo dela. Um teste tenta o
`INSERT` direto e assere `23505`.

**`measurements.value`, `analytes.reference_low` e `reference_high` são
`numeric`**, e saem do driver como TEXTO pela decisão já registrada acima. A
consequência atravessa até o contrato: o SDL publica esses três campos como
`String`, e a comparação com a faixa de referência é feita em `bigint`
escalado, nunca em ponto flutuante. É o único lugar do sistema em que o número
é um resultado clínico, e `0.1 + 0.2` é o argumento inteiro.

**Nenhuma tabela nova tem `DEFAULT now()`.** `recorded_at` vem do `Clock`
injetado; `requested_on` e `reported_on` são `date` — dias de calendário que
vêm do pedido, como `issued_on` da prescrição, porque são fato clínico e não
carimbo.

**A faxina do banco passou a custar quatro conexões.** `resetToSeed` abre uma
por role, porque não existe conexão que alcance dois schemas. Eram duas na Fase
1 e três na Fase 2. O número é gravado no `results.json` do benchmark, e é a
fronteira aparecendo onde ninguém espera.
