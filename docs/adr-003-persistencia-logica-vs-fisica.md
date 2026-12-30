# ADR-003 — Separação lógica de bases, e não física

**Situação:** aceita · **Data:** 30/12/2026 · **Fase:** 3 (marco `m3`)
**Substitui:** nada · **Afeta:** `docs/arquitetura/06-topologia-fisica.md`,
`docs/arquitetura/07-persistencia.md`, `docs/arquitetura/09-seguranca.md`

---

## Contexto

O padrão **Database per Service** diz que cada serviço é dono dos seus dados e
ninguém mais os alcança. Ele não diz *onde* esses dados moram. Duas leituras
cabem no mesmo padrão:

- **separação lógica** — uma instância de banco, um schema por serviço, um role
  por serviço, nenhuma concessão cruzada;
- **separação física** — uma instância por serviço, cada uma com o seu processo,
  o seu disco e o seu ciclo de vida.

O material da disciplina é explícito sobre qual pergunta vem antes: *"saber
diferenciar a visão lógica da visão física é importante na arquitetura de
microsserviços para evitar complexidade acidental na infraestrutura de dados."*

Esta decisão existe porque a separação física **parece** mais correta. Três
containers de Postgres num `docker-compose.yml` têm aparência de rigor, e
custam uma linha a mais no arquivo. É exatamente esse o problema: a
complexidade acidental que o material cita não é a que dói ao ser escrita, é a
que dói ao ser operada.

---

## Decisão

**Uma instância Postgres. Um schema e um role por serviço. Nenhuma concessão
cruzada. A separação física fica modelada, com gatilho nomeado, e não
construída.**

O que está construído, e é imposto pelo banco e não por convenção:

| Peça | Como |
|---|---|
| Um schema por serviço | `ehr`, `pharmacy`, `laboratory`, mais `readmodel`, `saga` e `audit` |
| Um role por serviço | `ehr_app`, `pharmacy_app`, `laboratory_app`, `saga_app`, `readmodel_app`, `gateway_app` |
| Nenhuma concessão cruzada | `ehr_app` não tem `USAGE` em `pharmacy`. Não há o que desligar: é a AUSÊNCIA de um `GRANT` que produz a negação |
| Migrations pelo dono | Cada arquivo declara `apply-as:` e o runner assere `current_user` antes de executar. Nunca superusuário |
| `audit` com dono separado | `audit_owner` não é serviço nenhum. Quem ESCREVE na trilha não é quem MANDA nela, e sem isso o `REVOKE UPDATE, DELETE` seria reversível por quem ele restringe |

**A prova é um teste que falha de propósito.** Conectado como `ehr_app`, um
`SELECT` em `pharmacy.stock_items` é recusado pelo Postgres com `42501`
(`insufficient_privilege`), e o teste assere o **código de erro**, nunca a
mensagem — mensagem muda com locale e versão. O `JOIN` entre dois serviços não
"fica mais difícil": ele **não roda**. `yarn evidence:denied-join` imprime a
recusa e o controle ao lado.

E o controle é a metade que faz a recusa significar alguma coisa: **a mesma
consulta, por um role que pode atravessar os dois schemas, devolve as linhas.**
A consulta é bem formada, os dados estão lá, e o que a impede é permissão.

---

## O custo, e ele é o motivo de este ADR existir

### 1. O domínio de falha compartilhado

**Uma instância é um ponto único de falha para os quatro processos e para o
mediador.** O banco cair não degrada um serviço: derruba a plataforma inteira.
Isso enfraquece o condutor **confiabilidade** que o próprio README lista, e
esconder essa linha custaria mais do que ela rende — um leitor atento nota, e a
partir daí o resto do documento fica sob suspeita.

Com a Fase 3b o custo ficou **maior**, e vale dizer onde: a trilha de auditoria
de leitura é **síncrona e fail-closed**. Uma leitura de prontuário que não pode
ser registrada é recusada com `503`. Então o mesmo Postgres que guarda o
domínio é agora também o que decide se uma leitura acontece — e ele está no
mesmo container, no mesmo disco e no mesmo ciclo de vida.

A separação física **não resolve isso sozinha**: ela divide o domínio de falha
do domínio, não o da auditoria. O que resolveria a auditoria é outra coisa —
uma instância dedicada a `audit`, que é a primeira separação física que este
sistema pediria, e não a dos serviços.

### 2. A autorização paga uma chamada a mais

`gateway_app` não enxerga schema de serviço nenhum — é o que a migration 014
impõe e o que `role-isolation.spec.ts` assere com `42501` para `ehr`,
`pharmacy` e `laboratory`. A consequência é concreta: para decidir "este médico
pode ler **este** exame?", o gateway precisa saber de quem o exame é, e **não
pode perguntar ao banco**. Ele pergunta ao serviço dono, por uma rota interna
(`GET /internal/ownership/exams/:id`), antes de decidir.

Uma chamada de rede a mais por requisição de recurso identificado. É a §7.4
cobrando o preço dela na camada de autorização, e está declarado em
`apps/gateway/src/ownership.ts` e no passo 9.

A saída fácil seria um `GRANT SELECT` em `laboratory.exams` para `gateway_app`
"só para autorizar". Ela faria do gateway o quinto componente a atravessar a
fronteira que `yarn evidence:denied-join` existe para demonstrar, e o
argumento inteiro deste ADR cairia junto.

### 3. Vizinhança de recursos

Schemas na mesma instância dividem conexões, memória, WAL e vacuum. Uma
consulta pesada do Laboratório compete com a escrita do Prontuário, e nenhum
`GRANT` separa isso. Hoje não há medição que mostre contenção — e é por isso
que ela aparece como **gatilho** abaixo e não como problema.

---

## O gatilho da separação física, nominalmente

Esta decisão é revista — e a separação física passa a valer a pena — quando
**qualquer um** destes aparecer:

1. **Escala independente medida.** Um serviço precisa de um perfil de instância
   que os outros não precisam, e há número que mostre isso: contenção em nível
   de instância, não de consulta.
2. **RPO/RTO diferentes por serviço.** O Laboratório pode perder cinco minutos
   e o Prontuário não pode perder nada. Com uma instância, a política de backup
   é a mais exigente das três, aplicada a todas.
3. **Exigência regulatória de residência de dados.** Um dos schemas precisa
   ficar noutra jurisdição. Nenhum `GRANT` resolve geografia.
4. **Domínio de falha inaceitável para um dos serviços.** Alguém decide que a
   notificação de resultado não pode cair junto com a prescrição.
5. **Contenção medida em nível de instância** — conexões saturadas, WAL
   competindo, vacuum de uma tabela travando outra — e não resolvida por
   índice, por pool ou por consulta.

**Enquanto nenhum deles aparecer, três bancos são complexidade acidental com
aparência de competência**, que é exatamente o que o material da disciplina
manda não fazer.

E há uma propriedade que torna o gatilho barato de puxar: **nada no código
depende de os schemas estarem na mesma instância.** Cada serviço abre a sua
própria conexão, com o seu próprio role, e nenhuma consulta do repositório
atravessa schema — o banco recusaria. Separar fisicamente é mudar `POSTGRES_HOST`
por serviço e mover as migrations de cada schema para o seu alvo. A migração é
de infraestrutura, não de código, e é essa a propriedade que a separação lógica
imposta pelo banco compra.

---

## Consequências

### O que se ganha

- **Autonomia de dados verificável**, e não prometida: a fronteira é um código
  de erro do Postgres, não um acordo entre quem escreve o código.
- **Uma instância para operar** — um backup, um `pg_upgrade`, um conjunto de
  parâmetros, um lugar para olhar quando algo está lento.
- **O problema da §7.3 fica demonstrável.** O `JOIN` negado é a primeira
  evidência executável do custo da autonomia, e ele só é tão nítido porque a
  negação vem do banco. Com três instâncias, a consulta nem sequer teria onde
  ser escrita, e o leitor veria "não dá" em vez de ver o banco recusar.
- **A migração para o físico é de infraestrutura.** Ver acima.

### O que se perde, e está declarado

- **Domínio de falha compartilhado.** Item 1 acima. É o preço principal.
- **Uma chamada a mais na autorização de recurso identificado.** Item 2.
- **Vizinhança de recursos.** Item 3.
- **Nenhuma prova de que a separação física funcionaria.** Ela é descrita no
  passo 6 e no passo 12, e não é exercitada. O que o repositório prova é que
  ela não é *necessária* hoje, nunca que ela seria fácil.

### O que esta decisão NÃO prova

- **Não prova isolamento sob falha.** Os testes mostram que `ehr_app` não
  alcança `pharmacy`. Eles não mostram o que acontece quando a instância
  satura, quando um serviço abre conexões demais ou quando o disco enche — e
  nesses casos não há isolamento nenhum.
- **Não prova que a auditoria sobrevive ao banco.** Ela é fail-closed: se o
  Postgres cair, as leituras param. Isso é a escolha certa para dado de saúde e
  é também um ponto único de falha com nome.
- **Não diz nada sobre latência.** Nenhuma medição de tempo existe neste
  repositório, e nenhuma afirmação deste ADR se apoia em tempo.

---

## Alternativas consideradas

### Três instâncias Postgres, uma por serviço

**Rejeitada.** Resolve o domínio de falha do domínio e custa três backups, três
upgrades, três conjuntos de parâmetros e três lugares para olhar — sem que
nenhum dos cinco gatilhos acima tenha aparecido. E ela **removeria a evidência
central da §7.3**: com os dados em instâncias diferentes, o `JOIN` impossível
deixaria de ser uma recusa que se pode imprimir.

### Uma instância, um role só, schemas por convenção

**Rejeitada, e é a alternativa perigosa** — porque é a que mais se parece com a
decisão aceita. Com um role só, a separação existe no diagrama e não no banco:
qualquer consulta esquecida atravessa, qualquer `JOIN` roda, e a §7.3 passa a
ser uma afirmação sobre disciplina. É precisamente a diferença entre "o banco
recusa" e "nós combinamos de não fazer isso".

### Schema por serviço com `GRANT SELECT` cruzado para leitura

**Rejeitada.** É a forma educada da anterior. Leitura cruzada concedida é
acoplamento de schema: o `pharmacy` passa a poder depender da forma de uma
tabela do `ehr`, e mudá-la vira coordenação entre times. O caminho correto para
"preciso ler dado do outro serviço" é a API dele ou o modelo de leitura da
Fase 4 — não um `GRANT`.

### Banco embutido por serviço (SQLite, por exemplo)

**Rejeitada.** Daria isolamento máximo e tiraria do repositório a coisa que ele
está demonstrando: roles, `GRANT`/`REVOKE` e uma negação com código de erro.

---

## Como verificar esta decisão

```bash
docker compose up -d --wait
yarn db:migrate                 # uma conexão por migration, pelo role que ela declara
yarn evidence:denied-join       # a recusa e o controle, impressos
yarn test packages/persistence/src/role-isolation.spec.ts
```

O último exercita, com um Postgres de verdade: a identidade da conexão
(`current_user`, `session_user`, ausência de superusuário), a leitura do próprio
schema, as recusas cruzadas com `42501`, o `JOIN` negado com o controle
privilegiado ao lado, o append-only da trilha imposto por `REVOKE`, e as três
negações de `gateway_app` contra `ehr`, `pharmacy` e `laboratory` — que são a
forma executável do item 2 deste ADR.
