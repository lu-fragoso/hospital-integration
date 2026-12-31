# Hospital Integration Platform

> Integração entre sistemas hospitalares autônomos, cada fluxo usando o estilo de API que ele realmente pede.
> **Status: Fase 3 concluída — os quatro estilos de API e a segurança que dois repositórios adiaram para cá.** O EHR, a Farmácia, o **Laboratório** e o **mediador** rodam como **processos separados**, com bases logicamente separadas, e **nenhum deles publica porta ao host**: a única entrada é o **Gateway**, na 4000 (HTTPS) e na 4001 (gRPC). A prescrição é uma **SAGA de quatro passos e três compensações**, e as compensações **executam de verdade, contra broker e banco reais**, nas duas variantes. O Laboratório fala **três transportes**: REST na 4030, **GraphQL na 4032** e **WebSocket na 4033**. O Gateway valida **RS256 contra JWKS** com todos os casos negativos, decide **RBAC no nível do recurso** por uma matriz enumerada de 72 casas, escreve **auditoria de leitura síncrona e fail-closed**, termina **TLS** na borda e fala TLS com os serviços, e tem **circuit breaker por contagem com relógio injetado**. Uma **matriz de conformidade** roda a mesma autorização contra os quatro transportes e falha se eles divergirem. O **CQRS** continua planejado e não há front-end. Ver [o que existe e o que não existe](#o-que-existe-neste-commit).
> **Dados sintéticos.** Nenhum dado real de paciente é usado, armazenado ou processado neste projeto.

## O que este repositório mostra hoje

A espinha narrativa começa por um **problema**, não por uma solução. O problema
é o preço da autonomia de dados, e ele é executável.

```bash
docker compose up -d --wait   # a plataforma inteira, o Gateway e o Keycloak incluídos
yarn db:migrate               # uma conexão por migration, como o role que ela declara
yarn evidence:denied-join     # o problema
yarn benchmark:patient-history # o problema, medido e versionado
```

Saída real, colada de uma execução:

```
Connected identity (this is asserted by the suite, not just printed here):
  {"current_user":"ehr_app","session_user":"ehr_app","is_superuser":false}

$ SELECT id, medication_id FROM ehr.prescription_items  -- its own schema
  OK   [{"prescription_id":"PRE-00001","medication_id":"MED-00001","quantity":2},{"prescription_id":"PRE-00002","medication_id":"MED-00002","quantity":1}]

$ SELECT * FROM pharmacy.stock_items  -- another service
  DENIED  SQLSTATE 42501 — permission denied for schema pharmacy

$ JOIN ehr.prescriptions x pharmacy.stock_items  -- the query nobody can run
  DENIED  SQLSTATE 42501 — permission denied for schema pharmacy

$ UPDATE audit.access_log SET decision = 'deny'  -- append-only
  DENIED  SQLSTATE 42501 — permission denied for table access_log

--- and the control, which is what makes the denials mean something ---

$ the very same JOIN, as a role that may cross both schemas
  OK   [{"prescription_id":"PRE-00001","medication_id":"MED-00001","prescribed":2,"in_stock":40},{"prescription_id":"PRE-00002","medication_id":"MED-00002","prescribed":1,"in_stock":25}]

The query is well formed. The data is there. What stops it is permission.
Nothing in this repository solves that yet — CQRS arrives in phase 4.
```

Três coisas, e a terceira é a que vale:

1. **O `JOIN` entre dois serviços não fica "mais difícil". Ele não roda.** O
   Postgres recusa com `42501`, e é o código de erro — nunca a mensagem, que
   muda com locale e versão — que o teste assere.
2. **A conexão é conferida antes de qualquer negação ser aceita como negação.**
   `current_user`, `session_user` e a ausência de superusuário. Um teste de
   permissão conectado como superusuário jamais fica vermelho, e seria o verde
   mais confortável e mais inútil deste repositório.
3. **A mesma consulta, por um papel que pode atravessar, devolve as linhas.** É
   o controle que transforma a recusa em evidência: a consulta é legítima, os
   dados estão lá, e o que a impede é permissão.

O CQRS, que é a solução, chega na Fase 4. Até lá o problema fica publicado
**sem solução**, e isto está escrito de propósito.

### E a SAGA, nas duas variantes

`yarn demo:saga`, contra a plataforma de pé. **Saída real**, colada de
uma execução:

```
1. ORCHESTRATION. One request. The mediator calls the EHR over REST and the pharmacy over
   gRPC, in order, and answers with the whole saga log — because it is the only component
   that knows the saga ended.
  POST http://localhost:4040/sagas/prescriptions
  201  sagaId=SAGA-O-00001  conclusion=fulfilled
    CreatePrescription         attempt 1  started
    CreatePrescription         attempt 1  completed
    ReserveStock               attempt 1  started
    ReserveStock               attempt 1  completed
    ConfirmDispensation        attempt 1  started
    ConfirmDispensation        attempt 1  completed
    MarkPrescriptionFulfilled  attempt 1  started
    MarkPrescriptionFulfilled  attempt 1  completed
    MarkPrescriptionFulfilled  attempt 1  concluded  fulfilled
  stock MED-00001 -> {"medicationId":"MED-00001",...,"quantity":38,"reserved":0,"available":38}

2. CHOREOGRAPHY. The same four steps, the same seven units of code, and NOBODY decides the
   order: each service reacts to an event and runs its own step. The answer is PENDING,
   and the rest happens when the messages move.
  POST http://localhost:4010/prescriptions
  201  {"prescriptionId":"PRE-00004","sagaId":"SAGA-00003","status":"pending","eventId":"EVT-EHR-00003"}
       ^ PENDING. Nothing was reserved and nothing was dispensed yet.
  drive 1  ehr      published [EVT-EHR-00001, EVT-EHR-00002, EVT-EHR-00003]  handled []
  drive 1  pharmacy published [EVT-PHA-00001, ..., EVT-PHA-00004]  handled [EVT-EHR-00001, EVT-EHR-00003, EVT-PHA-00001, EVT-PHA-00003]
  drive 2  ehr      published [EVT-EHR-00004]  handled [EVT-PHA-00002, EVT-PHA-00004]
  settled after 3 drives
  GET  http://localhost:4010/prescriptions/PRE-00004
  200  {"prescriptionId":"PRE-00004",...,"status":"fulfilled","sagaId":"SAGA-00003","dispensationId":"DSP-00002",...}
  stock MED-00001 -> {"medicationId":"MED-00001",...,"quantity":36,"reserved":0,"available":36}

3. COMPENSATION, by the most honest path there is: no injection at all.
   MED-00003 has one unit on the shelf and this prescription asks for
   5. The pharmacy refuses because its own rule refuses.
  stock before -> {"medicationId":"MED-00003",...,"quantity":1,"reserved":0,"available":1}
  orchestration: sagaId=SAGA-O-00002
                 conclusion=compensated  failedStep=ReserveStock
    CreatePrescription         attempt 1  started
    CreatePrescription         attempt 1  completed
    ReserveStock               attempt 1  started
    ReserveStock               attempt 1  failed  ReserveStock was refused: MED-00003 has 1 unit(s) available and 5 were r
    MarkPrescriptionUnfulfilled attempt 1  started
    MarkPrescriptionUnfulfilled attempt 1  completed
    MarkPrescriptionUnfulfilled attempt 1  concluded  compensated
  choreography:  sagaId=SAGA-00004
  drive 1  ehr      published [EVT-EHR-00005, EVT-EHR-00006, EVT-EHR-00007]  handled []
  drive 1  pharmacy published [EVT-PHA-00005]  handled [EVT-EHR-00005, EVT-EHR-00007]
  drive 2  ehr      published [EVT-EHR-00008]  handled [EVT-PHA-00005]
                 PRE-00006 -> unfulfilled
  stock after  -> {"medicationId":"MED-00003",...,"quantity":1,"reserved":0,"available":1}

The shelf is EXACTLY what it was. Both variants compensated, over the same seven named
steps, and the only difference between them is who decided the order.
```

**Três coisas nessa saída não são cosméticas.**

A primeira: a resposta da ORQUESTRAÇÃO traz o log inteiro, e a da COREOGRAFIA
não traz nada parecido — porque na coreografia não existe componente que saiba
que a saga acabou. O log dela fica partido entre `ehr.saga_log` e
`pharmacy.saga_log`, e nenhum role alcança os dois: reconstruí-lo custa duas
conexões, pela mesma recusa `42501` do problema da §7.3. É essa diferença que
o `benchmark/saga-debuggability/` vai contar, e ela cai da arquitetura em vez
de ter sido desenhada para a medição.

A segunda: na drenagem da coreografia a Farmácia **confirma e ignora** os
eventos da saga orquestrada (`EVT-EHR-00001`, `EVT-PHA-00001`). Os dois
serviços publicam os mesmos fatos nas duas variantes; o que muda é quem reage.
Sem esse filtro as duas conduziriam a mesma saga ao mesmo tempo.

A terceira: a compensação ali **não foi injetada**. O seed tem um medicamento
com menos unidades do que o cenário pede, a Farmácia recusa porque a regra dela
recusa, e a prateleira volta ao valor exato de antes. A injeção de falha existe
e é exercitada — mas ela é para S3 e S4, que no caminho feliz funcionam e
precisam ser derrubados de fora.

### E a mesma prescrição, passo a passo, pela coreografia

`yarn demo:prescription`, contra a plataforma de pé. É a MESMA saga
coreografada da seção acima, narrada passo a passo — quem publica o quê, quem
consome o quê, e por que a resposta HTTP não espera a Farmácia. Saída real:

```
1. The EHR issues it. The aggregate ported from clean-vs-ddd evaluates the clinical
   invariants, and state and event are committed in the SAME transaction.
  POST http://localhost:4010/prescriptions
  201  {"prescriptionId":"PRE-00003","sagaId":"SAGA-00003","status":"pending","eventId":"EVT-EHR-00001"}
       ^ the answer says PENDING. Nothing was dispensed yet, and the HTTP call did not
         wait for the pharmacy. That is the outbox doing its job.

2. The messaging pump is driven EXPLICITLY. No timer, no sleep: each drive publishes
   what is pending and drains what has arrived, and the loop stops by exhaustion.
  drive 1  ehr      published [EVT-EHR-00001]  handled []
           pharmacy published [EVT-PHA-00001, EVT-PHA-00002]  handled [EVT-EHR-00001, EVT-PHA-00001]
  drive 2  ehr      published [EVT-EHR-00002]  handled [EVT-PHA-00002]
           pharmacy published []  handled []
  drive 3  ehr      published []  handled []
           pharmacy published []  handled []

3. The EHR side of the story, read from the EHR.
  GET  http://localhost:4010/prescriptions/PRE-00003
  200  {"prescriptionId":"PRE-00003","patientId":"PAT-0001","prescriberCrm":"CRM/MG 100001","issuedOn":"2026-03-01","status":"fulfilled","sagaId":"SAGA-00003","dispensationId":"DSP-00001","items":[...]}

4. The pharmacy side, read from the pharmacy — by PRESCRIPTION id, because the
   pharmacy has no notion of a patient.
  GET  http://localhost:4020/dispensations?prescriptionIds=PRE-00003
  200  {"dispensations":[{"dispensationId":"DSP-00001","prescriptionId":"PRE-00003","reservationId":"RSV-00001"}]}
  GET  http://localhost:4020/stock?medicationIds=MED-00001
  200  {"items":[{"medicationId":"MED-00001","label":"Medicamento Sintetico A","quantity":38,"reserved":0,"available":38}]}

THIS IS THE HAPPY PATH OF THE CHOREOGRAPHED SAGA, and it is only half of what phase 2
built. Nothing failed here, so nothing compensated. `yarn demo:saga` runs the same four
steps under the MEDIATOR as well, and then makes the pharmacy refuse — and the shelf
comes back to exactly what it was.
```

**O que move as mensagens é uma chamada, nunca um temporizador.** Não há
`setInterval`, não há `sleep` e não há daemon: `POST /internal/messaging/pump`
publica o que está pendente e drena o que chegou, e o laço para por exaustão. Um
caminho só — o mesmo que a suíte, o benchmark e o container usam —, porque dois
caminhos é como o que o CI exercita passa a divergir do que o desenvolvedor
roda. O custo está declarado: um sistema de produção precisaria de um agendador,
e ele não é desta fase.

### E o custo da autonomia, medido — com a resolução dele ao lado

<!-- traceability:readmodel.cqrs --> `benchmark/patient-history/` responde "o histórico completo de um paciente" de **duas** formas, e mede as duas em toda execução: o `fan_out`, que é o custo — `3` <!-- hi:results[patient-history].strategies.fan_out.requests --> requisições contra `3` <!-- hi:results[patient-history].strategies.fan_out.servicesThatMustBeUp --> serviços —, e o `read_model`, que é o CQRS da Fase 4 — `1` <!-- hi:results[patient-history].strategies.read_model.requests --> requisição, `1` <!-- hi:results[patient-history].strategies.read_model.readsToAnswer --> leitura no banco, e `3` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.eventsBehind --> eventos de atraso logo depois da escrita.

| | `fan_out` | `read_model` |
|---|---|---|
| Requisições | `3` <!-- hi:results[patient-history].strategies.fan_out.requests --> | `1` <!-- hi:results[patient-history].strategies.read_model.requests --> |
| Rodadas | `2` <!-- hi:results[patient-history].strategies.fan_out.waves --> | `1` <!-- hi:results[patient-history].strategies.read_model.waves --> |
| Serviços que precisam estar de pé | `3` <!-- hi:results[patient-history].strategies.fan_out.servicesThatMustBeUp --> | `1` <!-- hi:results[patient-history].strategies.read_model.servicesThatMustBeUp --> |
| Leituras no banco para responder | não medido | `1` <!-- hi:results[patient-history].strategies.read_model.readsToAnswer --> |
| **Eventos de atraso logo após a escrita** | **0** | `3` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.eventsBehind --> |

**A última linha é o preço, e ela está na mesma tabela de propósito.** Uma
comparação que publicasse só as quatro primeiras seria propaganda. E os **bytes
não entram nesta tabela**: o fan-out carrega tudo o que os três serviços
devolvem e o modelo de leitura carrega exatamente a resposta, então a diferença
é de *payload* e não de estratégia — o artefato marca aquela linha como
`comparable: false`.

**O fan-out NÃO foi apagado.** Ele continua medido, em toda execução, e o
`results.json` tem as duas colunas. Quem chegar no fim ainda roda o problema.

**O lado do problema**, inteiro: a consulta é recusada pelo Postgres com o
SQLSTATE `42501` <!-- hi:results[patient-history].deniedJoin.sqlstate -->, e a
recusa é gravada dentro do JSON; a **leitura rasgada** é forçada por barreira
explícita e não por corrida, com controle; e os serviços que precisam estar de
pé foram contados **matando um processo de cada vez**, com o artefato
registrando qual serviço quebrou em cada queda.

**O lado da solução**, com o preço colado: logo depois da escrita o modelo de
leitura está `3` <!-- hi:results[patient-history].staleness.afterTheWriteBeforeDriving.eventsBehind -->
eventos atrasado e **não conhece** a prescrição nova — e o gerador recusa
publicar se esse número for zero. Ele converge quando o consumidor é acionado, e
não antes. A projeção reconstruída do zero devolve o mesmo modelo, com
`0` <!-- hi:results[patient-history].reprocessing.rowsAfterClear --> linhas na
tabela entre o esvaziamento e a reaplicação — sem esse zero, CQRS é cache.

**E o achado que não estava no enunciado:** as duas estratégias erram de formas
diferentes. O fan-out devolve uma combinação que o banco **nunca teve**; o
modelo de leitura devolve um estado que o banco **teve**, só que não o último.
*Atrasada e consistente* contra *fresca e rasgada*.

`yarn demo:readmodel`, contra os containers de pé. **Saída real**, colada de uma
execução — e repare na ORDEM dos passos, que é a demonstração inteira:

```
1. EVERYTHING QUIET FIRST. The read model is driven until it has nothing left.
  eventsBehind 0  (queue 0, journal 6, applied 6)
  history      EXM-00001:resulted/RPT-00001  EXM-00002:collected  PRE-00001:pending

2. A WRITE, and the WRITE SIDE ONLY is pumped. The projection is NOT driven.
  the EHR answered PRE-00003 as "pending"

3. NOW LOOK. This is the inconsistency, and it is the point of the phase.
  eventsBehind 3  (queue 3, journal 6, applied 6)
  history      EXM-00001:resulted/RPT-00001  EXM-00002:collected  PRE-00001:pending
  the read model DOES NOT KNOW PRE-00003, and the write side does

4. DRIVE THE CONSUMER. Nothing else changed between step 3 and here.
  applied 3 journal entries
  eventsBehind 0
  history      EXM-00001:resulted/RPT-00001  EXM-00002:collected  PRE-00001:pending  PRE-00003:fulfilled/DSP-00001

5. REPROCESSING. The projection is emptied and rebuilt from its own journal.
  rows 6 -> 0 (emptied) -> 6, replaying 9 journal entries
  history      EXM-00001:resulted/RPT-00001  EXM-00002:collected  PRE-00001:pending  PRE-00003:fulfilled/DSP-00001
  identical to before the rebuild: yes
```

**O passo 3 é o que quase todo material pula.** Se o passo 4 acontecesse antes
dele, tudo ficaria verde sobre um modelo sempre fresco — e a prova de que a
inconsistência existe viraria uma frase.

**E o passo 5 é o que separa CQRS de cache.** O `0` no meio não é cosmético: a
projeção é idempotente, então reaplicar por cima das linhas antigas devolveria
o mesmo resultado sem nunca ter reconstruído nada.

E a mesma leitura **atrás da entrada única**, com token real do Keycloak
(`yarn demo:gateway`, com a sobreposição de desenvolvimento para o contador de
leituras ser alcançável):

```
2b. THE COMPOSED PATIENT HISTORY, through the gateway, in ONE request.
  REST      200  {"patientId":"PAT-0001","entries":[{"kind":"exam","entryId":"EXM-00001","status":"resulted","linkedId":"RPT-00001"},{"kind":"exam","entryId":"EXM-00002","status":"collected","linkedId":null},{"kind":"prescription","entryId":"PRE-00001","status":"pending","linkedId":null},{"kind":"prescription","entryId":"PRE-00003","status":"fulfilled","linkedId":"DSP-00001"}]}
  database reads to answer it: 1   (counted by the Kysely driver inside the read model process)
  and for a physician responsible for somebody else: 403 {"error":{"name":"Forbidden","policy":"deny:patient_history.read","message":"forbidden"}}
  the denial cost 0 reads of the read model: the decision happens BEFORE it is touched
```

**A última linha é uma propriedade de segurança, não de desempenho.** Se uma
negação custasse uma leitura, o gateway estaria lendo o recurso para decidir se
pode lê-lo.

### O Laboratório, e os três transportes dele

O terceiro serviço é onde os quatro estilos de API deixam de ser uma tabela e
viram três portas. Ele responde **REST** na 4030 (a leitura rasa que o fan-out
consome e os dois comandos), **GraphQL** na 4032 (a visão composta de um exame)
e **WebSocket** na 4033 ("resultado pronto", empurrado).

`yarn demo:laboratory`, contra os containers de pé. **Saída real**, colada de
uma execução:

```
1. SUBSCRIBE on the WebSocket (4033), and wait for the acknowledgement BY EVENT.
  subscribed to PAT-0001

2. THE COMPOSED VIEW on GraphQL (4032): exam, panel, analytes, report and
   measurements, in ONE round trip. REST would need five.
{
  "exam": {
    "id": "EXM-00001",
    "patientId": "PAT-0001",
    "status": "resulted",
    "requestedOn": "2026-01-03",
    "panel": {
      "code": "PNL-0001",
      "name": "Painel Sintetico A",
      "specimen": "blood",
      "analytes": [
        { "code": "ANA-0001", "name": "Analito Sintetico A1", "unit": "g/dL",
          "referenceLow": "12.000", "referenceHigh": "16.000" },
        { "code": "ANA-0002", "name": "Analito Sintetico A2", "unit": "10^3/uL",
          "referenceLow": "4.000", "referenceHigh": "11.000" }
      ]
    },
    "report": {
      "id": "RPT-00001",
      "conclusion": "Within the synthetic reference range",
      "signedBy": "CRM/MG 100001",
      "reportedOn": "2026-01-06",
      "measurements": [
        { "value": "13.500", "withinReferenceRange": true,
          "analyte": { "code": "ANA-0001", "name": "Analito Sintetico A1", "unit": "g/dL" } },
        { "value": "7.200", "withinReferenceRange": true,
          "analyte": { "code": "ANA-0002", "name": "Analito Sintetico A2", "unit": "10^3/uL" } }
      ]
    }
  }
}

3. THE 200 THAT IS NOT SUCCESS. The same query against an exam that does not
   exist answers HTTP 200 with a null body — which is why the client of this
   repository checks the body and not the status.
  HTTP 200  {"data":{"exam":null}}

4. A NEW EXAM and its REPORT, over REST (4030).
  requested EXM-00004
  reported  RPT-00002, written to 1 socket(s)

5. THE PUSH, received on the WebSocket. Waited for BY EVENT.
  {"type":"exam.result.ready","examId":"EXM-00004","patientId":"PAT-0001",
   "panelCode":"PNL-0002","reportId":"RPT-00002","status":"resulted"}
```

Três coisas nessa saída não são enfeite:

**O passo 3 é a armadilha, exercitada.** GraphQL não usa o código de status para
dizer que deu errado: um identificador inexistente, um resolver que lança e um
campo nulo onde o esquema diz `!` voltam todos **HTTP 200**. O repositório irmão
publicou um número medido num caminho de erro por causa disso. O cliente daqui
(`graphqlQuery`) recusa pelo **corpo** — `errors` não vazio ou `data` ausente —,
e há falha construída para os dois casos, inclusive um endpoint apontado para um
Postgres que não existe, que responde 200 com `errors`.

**O passo 5 é esperado por evento, nunca por `sleep`.** As mensagens do socket
são enfileiradas desde a conexão, de modo que nem a ordem entre "o laudo saiu" e
"alguém pediu a próxima mensagem" importa. O único prazo que existe é um cão de
guarda: ele nunca produz sucesso, só uma falha com nome.

**O serviço nasce com DataLoader.** Não por cautela: o irmão mediu
`51` <!-- hi:decisions[transport.exam-composed-view.graphql].caveats.nPlusOne.value -->
chamadas de repositório para listar 50 exames sem loader, contra 2 com um loader
por requisição. Aqui a prova é local e é sobre o custo não crescer: a mesma
consulta sobre 2, 5 e 10 exames custa **o mesmo número** de idas ao banco com os
loaders ligados, e **três a mais por exame** com eles desligados — mesmo
esquema, mesmos resolvers, mesmo banco, só o lote e a memória por requisição
desligados.

> **"Resultado pronto" não atravessa o broker, e isso é decisão declarada.** O
> assinante dele é um **cliente**, não um serviço: a §7.1 escolheu WebSocket
> exatamente porque o Laboratório empurra para quem está olhando a tela. O custo
> está escrito no código: a entrega é **por processo**, e um laudo emitido numa
> réplica não alcançaria um cliente conectado a outra. O gatilho para pôr o
> broker no meio é a segunda réplica, e escala está fora de escopo pela §7.10.

### O Gateway, e a segurança que dois repositórios adiaram para cá

A §8 do spec adiou autenticação do `api-styles-lab` **e** do
`micro-frontends-4-ways` para este repositório. Então aqui ela não pode ser
decorativa — e "não decorativa" tem significado preciso: **cada forma conhecida
de contornar um verificador de JWT tem um teste que a constrói e assere a
recusa pelo CÓDIGO dela**, e a autorização é uma matriz enumerada, não uma
coleção de casos que alguém lembrou.

`yarn demo:gateway`, contra o compose **padrão** — sem a sobreposição `dev`,
porque é exatamente isso que ele mostra. **Saída real, colada de uma execução:**

```
1. A REAL TOKEN, from the Keycloak in the compose, by the password grant.
  iss  http://localhost:4080/realms/hospital
  aud  "hospital-gateway"
  sub  b3247c1d-6629-4e5d-8e03-1b8f6fcd1e09
  roles ["physician"]
  practitioner_id     CRM/MG 100001
  patients_under_care ["PAT-0001"]

2. THE SAME RESOURCE, THROUGH THREE TRANSPORTS, with the same token.
  REST      200  {"exams":[{"examId":"EXM-00001","patientId":"PAT-0001",...
  GraphQL   200  {"data":{"exams":[{"id":"EXM-00001","status":"resulted",...
  WebSocket subscribed to PAT-0001

3. THE SAME REQUEST, by a physician who is responsible for somebody else.
  REST      403  {"error":{"name":"Forbidden","policy":"deny:exam.read","message":"forbidden"}}
  GraphQL   403  {"error":{"name":"Forbidden","policy":"deny:exam.read","message":"forbidden"}}

4. THE AUDIT ROWS these requests left, read from Postgres as gateway_app.
  allow rest      exam/PAT-0001  by b3247c1d-…  policy=physician.exam.read
  allow graphql   exam/PAT-0001  by b3247c1d-…  policy=physician.exam.read
  allow websocket exam/PAT-0001  by b3247c1d-…  policy=physician.exam.read
  deny  rest      exam/PAT-0001  by 5428860b-…  policy=deny:exam.read
  deny  graphql   exam/PAT-0001  by 5428860b-…  policy=deny:exam.read
  and the gateway cannot rewrite it: SQLSTATE 42501

5. THE FOURTH TRANSPORT: a pharmacy command over gRPC, through the gateway.
  pharmacist   OK      {"reservation_id":"RSV-00001","already_applied":false}
  physician    PERMISSION_DENIED  forbidden

6. AND THE SERVICES BEHIND IT PUBLISH NO PORT AT ALL.
  port 4010 did not connect
  port 4030 did not connect
  port 4040 did not connect
```

Cinco coisas nessa saída não são enfeite:

**O passo 3 é a negação que todo mundo esquece.** O segundo token é de um
médico **de verdade**, com papel de verdade, assinado pelo mesmo Keycloak — e o
paciente não é dele. É isso que separa "RBAC na rota" de "RBAC no recurso": a
rota é a mesma, o papel é o mesmo, e a resposta muda porque a **instância** é
outra. A matriz enumera as **72 casas** (3 papéis × 4 recursos × 2 ações × 3
relações) contra uma tabela literal escrita à mão.

**O passo 2 e o passo 3 falam de três transportes, e eles concordam.** Isso não
é coincidência nem cuidado: `e2e/cross-transport-conformance.spec.ts` roda a
mesma matriz contra REST, GraphQL, WebSocket e gRPC e **falha se as decisões
divergirem**. É a quarta falha deste projeto — superfície divergindo entre
transportes — impedida por não haver uma segunda regra para divergir.

**O passo 4 é a auditoria de LEITURA**, que é a que a §7.5 pede e a que quase
ninguém escreve: trilha de escrita sai de graça de qualquer `INSERT` com
`recorded_at`; a de leitura exige um lugar por onde as leituras passem. As três
linhas de `allow` diferem **apenas na coluna `transport`** — a conformidade
auditável depois do fato, e não só no teste. E ela é **síncrona e
fail-closed**: uma leitura que não pode ser registrada é recusada com `503`, e
o serviço nem sequer é chamado.

**O `42501` no fim do passo 4 é o banco recusando**, não o código. A trilha é
append-only por `REVOKE UPDATE, DELETE`, e quem escreve nela não é quem a
possui.

**O passo 6 é a prova da entrada única.** Não há flag para desligar: as portas
dos quatro serviços simplesmente não estão mapeadas no perfil padrão.

E o que o passo 1 esconde: **o token veio de um Keycloak de verdade, e a suíte
não usa Keycloak nenhum.** A §7.5 tira o Keycloak do caminho de teste por
decisão; a suíte usa um emissor local com par de chaves fixo. A divisão só é
honesta porque o código do gateway é **idêntico** nos dois casos — muda a URL
do JWKS, e mais nada — e só não é um buraco porque há **três** provas de que as
raízes de confiança são diferentes. A terceira roda contra o container:

```
$ yarn evidence:trust-roots
1. THE REALM PUBLISHES 2 key(s), and none of them is the fixture.
     kid=zI4hs2sUhMq0ybwupoWd-4npULtaNWLBjfjlHxUG_Lk alg=RS256 n=rtGUNDiSJfzI4qUZ0A6X3g6h...
     fixture kid=local-issuer-a n=rcfc90CRTRCOOa-sdvKyHxMS...
     -> no overlap, by key material and by kid.
2. A TOKEN SIGNED BY THE SUITE FIXTURE, verified against the REAL realm key set:
     REFUSED  reason=unknown_key
3. CONTROL: a token issued BY the realm, verified against the SAME key set:
     ACCEPTED kid=zI4hs2sUhMq0ybwupoWd-4npULtaNWLBjfjlHxUG_Lk
4. AND THE MIRROR: a token issued by the realm, verified against the SUITE key set:
     REFUSED  reason=unknown_key
```

O detalhe do passo 3 dessa saída é o que faz os outros significarem alguma
coisa: **sem o controle, "recusou" poderia significar "este verificador recusa
tudo".**

<!-- traceability:security.policy-decision-point --> **Uma função de política, quatro pontos de aplicação, por convenção de arquitetura e não por achado experimental:** `packages/security` é um pacote e não um middleware do gateway, porque a quarta falha deste projeto foi superfície divergindo entre transportes — e a forma de não cometê-la é não haver uma segunda regra para divergir. A matriz de conformidade **prova** a propriedade; ela não a estima.

<!-- traceability:security.issuer-split --> **Keycloak no compose, emissor local na suíte: também convenção, e com a consequência declarada.** O Keycloak é pesado e a §7.5 o tirou do caminho de teste; a divisão só é honesta porque o código do gateway é idêntico nos dois casos — muda a URL do JWKS — e só não é um buraco por causa das três provas de que as raízes diferem. Se o Keycloak um dia não couber no compose, a linha vira "modelado", com a consequência escrita, nunca em silêncio.

O que é construído e o que é demonstração está separado por extenso no
[passo 9](docs/arquitetura/09-seguranca.md), e os limites — sem mTLS, sem
vault, sem política de rede, **e não conforme à LGPD** — estão em
[decisões adiadas](#decisões-adiadas-e-o-que-isso-custa-agora).

## O problema

Um hospital opera sistemas autônomos, cada um responsável por um aspecto do cuidado ao paciente:

| Sistema | Responsabilidade |
|---|---|
| **EHR** (Registros Médicos Eletrônicos) | Repositório central: histórico, diagnósticos, terapias anteriores, alergias |
| **Laboratório** | Execução de análises e emissão de laudos |
| **Farmácia** | Estoque de medicamentos e prescrições |

Eles precisam conversar. A tentação é padronizar tudo em REST e seguir a vida — e é exatamente aí que a integração começa a apodrecer, porque os fluxos têm exigências opostas.

> **Nota de escopo.** O cenário original da disciplina inclui um quarto sistema, de **Agendamento**. Ele foi cortado deliberadamente: seu fluxo principal — agendamento urgente via WebSocket — demonstra a mesma capacidade que a notificação de resultado de exame do Laboratório. Seria 25% a mais de trabalho repetindo uma demonstração já existente. Nenhum padrão se perde com o corte. Retorna como extensão se houver fôlego ao final.

## Por que este domínio

Foi escolhido por três razões, e a terceira é a que mais importa:

1. É um domínio com **contextos limitados naturais** — cada sistema tem vocabulário próprio e dono próprio.
2. Tem **dado sensível de verdade**, o que torna autenticação, autorização, criptografia em trânsito e trilha de auditoria requisitos reais, não enfeite.
3. Tem uma **transação distribuída legítima**. A prescrição de um medicamento atravessa EHR → Farmácia → baixa de estoque. Se o estoque não atende, a prescrição precisa ser compensada. Isso justifica SAGA porque o negócio exige — não porque o padrão é bonito.

Esse terceiro ponto é deliberado. Demonstrar SAGA num domínio que não precisa dele prova o oposto de competência arquitetural.

## Mapa de decisões por fluxo

Cada escolha aponta para a medição feita no [`api-styles-lab`](https://github.com/lu-fragoso/api-styles-lab).
A coluna **Lastro** diz o que sustenta cada linha, **com a ressalva colada** —
uma citação que publica a vantagem e esconde o preço dela mente por omissão.

Cada linha é conferida por `scripts/check-traceability.ts`, que roda dentro do
`yarn test`: ele resolve o número citado dentro do `results.json` **real** do
repositório irmão, no commit pinado em [`docs/traceability.json`](docs/traceability.json),
e fica vermelho se divergir.

| Fluxo | Estilo | Por quê | Lastro |
|---|---|---|---|
| Prescrição: EHR → Farmácia | **RPC / gRPC** | É um comando, não um recurso: o contrato recusa em tempo de compilação uma chamada que um `POST` com corpo solto aceitaria | <!-- traceability:transport.prescription.grpc --> Payload binário contra JSON: razão `0.3892` <!-- hi:decisions[transport.prescription.grpc].value -->, isto é `2.57` <!-- hi:decisions[transport.prescription.grpc].derived.timesSmaller.value --> vezes menor — **mas** sob gzip nos dois lados a razão sobe para `0.8229` <!-- hi:decisions[transport.prescription.grpc].caveats.gzip.value --> e a vantagem cai para `1.22` <!-- hi:decisions[transport.prescription.grpc].caveats.gzip.derived.timesSmaller.value -->, e o gateway **vai** comprimir |
| Notificação de resultado de exame | **WebSocket** | O Laboratório empurra assim que fica pronto, em vez de o cliente perguntar em ciclo | <!-- traceability:transport.exam-notification.websocket --> Descobrir uma mudança de estado custou razão de requisições `0.125` <!-- hi:decisions[transport.exam-notification.websocket].value --> entre push e polling — **mas** a unidade é o ciclo de polling, nunca o milissegundo, e a bancada tinha `1` <!-- hi:decisions[transport.exam-notification.websocket].caveats.oneClient.value --> cliente |
| Visão composta de um exame (dentro do Laboratório) | **GraphQL** | Uma requisição no lugar de cinco para montar a mesma visão | <!-- traceability:transport.exam-composed-view.graphql --> `5` <!-- hi:decisions[transport.exam-composed-view.graphql].value --> idas e voltas contra `1` <!-- hi:decisions[transport.exam-composed-view.graphql].companions.graphqlRoundtrips.value --> — **mas** `1787` <!-- hi:decisions[transport.exam-composed-view.graphql].caveats.sortingBias.value --> dos bytes do lado REST vêm de uma ordenação que falta no nível 2, e sem o viés seriam `485` <!-- hi:decisions[transport.exam-composed-view.graphql].caveats.withoutBias.value --> B contra 500 B; e o GraphQL cobra N+1: `51` <!-- hi:decisions[transport.exam-composed-view.graphql].caveats.nPlusOne.value --> chamadas de repositório para listar 50 exames |
| Sincronização cadastral do paciente | **REST** | Recurso identificável por URL, CRUD puro, fácil de estender a novos sistemas | <!-- traceability:transport.patient-sync.rest --> **Convenção.** Escolha por uniformidade e previsibilidade para quem integrar depois |

**Sobre velocidade, e esta é uma correção em relação ao que este README dizia
antes.** A versão anterior justificava o gRPC por *"baixa latência"*. O
`api-styles-lab` mediu latência desde então, com k6, e o resultado **não
sustenta** essa justificativa: naquela bancada o gRPC tem a maior mediana em
todas as comparações de p50 de que participa. A escolha do gRPC aqui é de
**força de contrato e tamanho de payload**, e a palavra "latência" não aparece
na linha dele — há um guarda que a recusa, em `docs/traceability.json`, campo
`forbiddenInReadmeLine`.

> A visão composta do **Laboratório** (exame + paciente + requisitante +
> anteriores) e o **histórico completo do paciente** são duas coisas
> diferentes, e confundi-las desmonta a narrativa. A primeira é intra-serviço e
> é o caso do GraphQL. A segunda atravessa serviços e é o caso do CQRS, que
> existe desde a Fase 4 — num processo próprio, num schema próprio, alimentado
> por evento e **atrasado por construção**.

## O que existe neste commit

| Peça | Estado |
|---|---|
| Monorepo Yarn 4 Workspaces, com guarda de versão uniforme de dependência | **Construído** |
| Postgres com um schema e um role por serviço, sem concessão cruzada | **Construído** |
| Trilha de auditoria append-only imposta por `REVOKE`, com dono separado | **Construído** |
| Migrations SQL aplicadas **cada uma pelo role que a declara** | **Construído** |
| Contratos de prescrição (`.proto`) e os treze eventos que atravessam o exchange | **Construído** |
| Agregado `Prescription`, portado do `clean-vs-ddd` com verificação de deriva | **Construído** |
| Rastreabilidade mecanizada + guarda de prosa com âncoras | **Construído** |
| **EHR** — REST de cadastro e emissão, prescrição em forma DDD, schema `ehr` como `ehr_app` | **Construído** |
| **Farmácia** — estoque, reserva, dispensação, servidor gRPC na 4021, schema `pharmacy` como `pharmacy_app` | **Construído** |
| **Outbox transacional** — estado e evento na mesma transação, relay publicando depois | **Construído** |
| **Inbox com deduplicação** — mensagem de broker e comando gRPC, um mecanismo só | **Construído** |
| Caminho feliz ponta a ponta, com os serviços em **processos separados** | **Construído** |
| **`benchmark/patient-history/`** — o custo da autonomia de dados **e a resolução dele**, lado a lado, medidos e versionados | **Construído** |
| Documento de arquitetura, passos 1 a 7, 9 e 10 — com o 5 e o 7 reabertos e fechados na Fase 4 | **Construído** |
| `docker compose up --build` com a plataforma inteira: nove serviços de pé, mais o `tls` que termina | **Construído** |
| **Os quatro passos e as três compensações como unidades nomeadas**, reusadas pelas duas variantes | **Construído** |
| **Orquestração** — mediador em processo próprio, com log de saga persistido no schema `saga` | **Construído** |
| **Coreografia** — cada serviço reage a eventos; **nenhum componente conhece a sequência**, imposto por regra de dependência | **Construído** |
| **Injeção de falha no limite de transporte** — interceptor gRPC, gancho do servidor JSON e middleware do consumidor AMQP | **Construído** |
| **Log de saga persistido**, nos três schemas, escrito por quem executa o passo | **Construído** |
| **Dead-letter queue** para a compensação que falha, com `compensation_failed` no log | **Construído** |
| **A matriz completa de dez cenários de compensação**, cada um com as três asserções | **Construído** |
| **Idempotência por reentrega, independência de ordem e concorrência pela última unidade** | **Construído** |
| **`benchmark/saga-debuggability/`** — a comparação da §7.2 como número | **Construído** |
| **ADR-002 — orquestração ou coreografia**, com os números ancorados | **Construído** |
| **Laboratório** — exames e laudos, schema `laboratory` como `laboratory_app` | **Construído** |
| **GraphQL na 4032** — a visão composta de um exame, esquema-primeiro, SDL lido do disco no boot | **Construído** |
| **DataLoader por requisição**, com o N+1 provado ligando e desligando o lote sobre a mesma consulta | **Construído** |
| **WebSocket na 4033** — "resultado pronto", empurrado a quem assinou, esperado por evento nos testes | **Construído** |
| **A terceira coluna do `benchmark/patient-history/`** — o fan-out atravessando três serviços | **Construído** |
| **Gateway** — a única entrada, HTTPS na 4000 e gRPC na 4001, com os quatro processos atrás | **Construído** |
| **Validação RS256 contra JWKS**, com os dez casos negativos construídos e asseridos pelo código da recusa | **Construído** |
| **RBAC no nível do recurso** — 90 casas enumeradas contra tabela literal, com a relação como terceira dimensão | **Construído** |
| **Cobertura de política por construção** — 17 superfícies, e uma sem política é build vermelho | **Construído** |
| **Matriz de conformidade entre os quatro transportes** — divergência é falha | **Construído** |
| **Auditoria de leitura síncrona e fail-closed**, append-only imposta pelo banco | **Construído** |
| **TLS na borda e para os serviços**, com CA interna gerada na subida e nunca versionada | **Construído** |
| **Circuit breaker por contagem**, com relógio injetado e o curto-circuito asserido | **Construído** |
| **Keycloak no compose** com realm de fixture, e emissor local na suíte — com a prova de que as raízes diferem | **Construído** |
| **ADR-003** (lógico × físico) e **ADR-004** (Yarn 4 + `node-modules`) | **Construído** |
| **Modelo de leitura** — schema `readmodel` com role próprio, projeção consumindo do broker, histórico completo em **uma** leitura | **Construído** |
| **O teste que prova a inconsistência** — logo após a escrita o modelo está atrasado, e converge só quando o consumidor é acionado | **Construído** |
| **Reprocessamento** — a projeção reconstruída do zero devolve o mesmo modelo, com a tabela comprovadamente esvaziada no meio | **Construído** |
| **A segunda coluna do `benchmark/patient-history/`**, com o `fan_out` continuando executável ao lado | **Construído** |
| **Auditoria estendida ao modelo de leitura** — recurso `patient_history`, com a negação registrada e sem custar uma leitura | **Construído** |
| **ADR-005 — CQRS**, com o preço: atraso, reprocessamento e duplicação de dado | **Construído** |
| A 4031 (gRPC do Laboratório) | Ainda não implementado |
| mTLS, vault, política de rede, federação de identidade | Ainda não implementado |
| Micro frontends | Ainda não implementado |
| Medição de latência própria | Ainda não implementado |

**A matriz, por extenso.** Quatro pontos de falha × duas variantes mais os
dois caminhos felizes = `10` <!-- hi:results[saga-debuggability].matrix.scenarios --> cenários, em
`packages/saga/compensation/matrix.spec.ts`, contra três processos, um RabbitMQ
e um Postgres de verdade. Os `8` <!-- hi:results[saga-debuggability].matrix.scenariosWithANegativeControl -->
que falham carregam, cada um, as **três** asserções do plano: o passo
compensado executou, lido do log de saga no banco; o valor literal voltou à
prateleira, nunca uma desigualdade; e o **controle negativo** terminou em
sucesso. A terceira é a que faz as outras duas significarem alguma coisa — um
teste de compensação sem controle negativo passa igualmente contra um sistema
que está simplesmente quebrado —, e a suíte falha dizendo "the control of X
measures nothing" se os dois ramos terminarem no mesmo estado.

**E o que o controle negativo é, em cada caso.** Para os cenários injetados
(S3 e S4) é o mesmo pedido, com o mesmo plano de falha registrado, num processo
subido **sem** `HOSPITAL_FAULT_INJECTION`: uma variável de ambiente é a única
diferença. Para os cenários de domínio (S1 e S2) não há injeção para desligar,
e a variável é o **fato**: o paciente deixa de ser alérgico, a demanda passa a
caber na prateleira. Um controle que não move variável nenhuma não isola nada.

**E a compensação que falha não se resolve sozinha.** Quando uma compensação
esgota as tentativas pinadas, a mensagem vai para a dead-letter exchange, o log
de saga registra `compensation_failed` com o nome do passo, a saga **não** é
marcada como concluída e o estoque fica preso. **A partir daí a resolução é
intervenção humana** — não há recuperação automática, e uma SAGA que alegasse
se recuperar de tudo seria uma SAGA que não foi exercitada.

## Requisitos arquiteturais

Elicitados como **condutores arquiteturais**, no vocabulário da disciplina, e
detalhados com cenário de qualidade e resposta arquitetural em
[`docs/arquitetura/02-condutores-arquiteturais.md`](docs/arquitetura/02-condutores-arquiteturais.md):

- **Segurança** — autenticação e autorização robustas, OAuth 2.0, criptografia em trânsito, validação rigorosa de entrada, auditoria contínua
- **Interoperabilidade** — sistemas heterogêneos, com novos sistemas previstos
- **Confiabilidade** — resultado de exame não pode se perder
- **Extensibilidade** — adicionar um novo sistema não pode exigir reescrever os existentes

## Padrões aplicados

A tabela diz o que cada um resolve e em que fase ele chega. As linhas que não
dizem **Construído** não são promessa disfarçada de progresso.

| Padrão | Onde | Para quê | Estado |
|---|---|---|---|
| **Database per Service** | Todos | Autonomia de dados; bases logicamente separadas | **Construído — a fronteira é imposta pelo banco** |
| **Outbox transacional / Inbox** | Entre o EHR e a Farmácia | Não existir estado sem o seu evento, nem efeito duas vezes | **Construído na Fase 1** |
| **SAGA** | Prescrição → estoque → dispensação | Consistência eventual sem transação distribuída; compensação quando o estoque falha | **Construído nas duas variantes — a compensação executa e está sob teste** |
| **Dead-letter queue** | A compensação que falha | Falhar alto em vez de em silêncio, quando o sistema não se resolve sozinho | **Construído na Fase 2** |
| **API Gateway** | Entrada única | Autenticação, autorização e auditoria antes de rotear | **Construído na Fase 3 — os quatro transportes, e nenhum serviço publica porta** |
| **Circuit Breaker** | Gateway → serviços | Impedir que um sistema lento derrube a cadeia | **Construído na Fase 3 — por contagem, com relógio injetado, e o curto-circuito é asserido** |
| **CQRS** | Consultas sobre o histórico do paciente | Separar leitura pesada da escrita transacional | **Construído na Fase 4 — uma requisição, uma leitura, e o atraso publicado em eventos** |

As duas variantes de SAGA — **coreografia** e **orquestração** — estão implementadas, sobre os MESMOS sete passos: a única diferença entre elas é quem decide a ordem. Há uma eficiência deliberada nisso: coreografia é o padrão **Broker** e orquestração é o padrão **Mediator**, do Capítulo 6 do livro da disciplina. Uma implementação demonstra dois conteúdos da ementa.

<!-- traceability:saga.variant-comparison --> A comparação entre elas não é sobre elegância. É a pergunta que se enfrenta em produção: **quando a saga falha no meio, qual das duas você consegue depurar?** A métrica é contagem, está em `benchmark/saga-debuggability/results.json` e sai de uma execução falha de cada variante: reconstruir a saga custa `1` <!-- hi:results[saga-debuggability].variants.orchestration.stepsToTrace --> artefato na orquestração contra `2` <!-- hi:results[saga-debuggability].variants.choreography.stepsToTrace --> na coreografia, e `1` <!-- hi:results[saga-debuggability].variants.orchestration.correlationLookups --> busca por `saga_id` contra `2` <!-- hi:results[saga-debuggability].variants.choreography.correlationLookups -->. Inserir um quinto passo no meio da saga mexe em `2` <!-- hi:results[saga-debuggability].variants.orchestration.servicesChangedToAddStep --> serviços contra `3` <!-- hi:results[saga-debuggability].variants.choreography.servicesChangedToAddStep --> — e o terceiro é a Farmácia, que não tem nada a ver com o passo novo. A coreografia ganha a linha que o plano previa: `1` <!-- hi:results[saga-debuggability].variants.choreography.servicesThatMustBeUpToStart --> processo precisa estar de pé para a saga começar, contra `3` <!-- hi:results[saga-debuggability].variants.orchestration.servicesThatMustBeUpToStart -->. A decisão, a hipótese que caiu e as cinco limitações estão em [`docs/adr-002-orquestracao-ou-coreografia.md`](docs/adr-002-orquestracao-ou-coreografia.md).

### A sequência problema → solução

A espinha narrativa do repositório é deliberada, e a ordem no git é parte dela:

1. **Database per Service** dá autonomia aos serviços — **feito na Fase 0**
2. ...e **cria** o problema: consulta que cruza serviços deixa de ser um `JOIN` — **demonstrado na Fase 0, com o banco recusando, e medido na Fase 1**: `benchmark/patient-history/results.json` grava a recusa, a leitura rasgada, as requisições, os bytes e os serviços que precisam estar de pé
3. **CQRS** resolve: um modelo de leitura para o histórico completo do paciente, alimentado por eventos — **construído na Fase 4**, e a mesma pergunta passou a ser respondida por `1` <!-- hi:results[patient-history].strategies.read_model.requests --> requisição contra um processo, com `1` <!-- hi:results[patient-history].strategies.read_model.readsToAnswer --> leitura no banco

Demonstrar o problema que a própria decisão criou, e então resolvê-lo, convence
mais que apresentar CQRS como escolha avulsa. **O fan-out não foi apagado quando
o modelo de leitura chegou:** as duas estratégias ficam lado a lado no mesmo
artefato, medidas na mesma execução, para sempre.

E o preço do CQRS está publicado junto com o ganho, no mesmo arquivo: o modelo
de leitura **fica atrasado**, o atraso é contado em eventos — nunca em
milissegundos —, o dado fica duplicado, e há uma dependência de ordem que ele
não elimina. Tudo isso em [`docs/adr-005-cqrs.md`](docs/adr-005-cqrs.md).

### Persistência: a distinção lógico × físico

<!-- traceability:persistence.logical-separation --> Bases **logicamente** separadas, uma por serviço; **fisicamente**, uma instância Postgres com schemas separados. É **convenção** de arquitetura apoiada no material da disciplina: *"saber diferenciar a visão lógica da visão física é importante na arquitetura de microsserviços para evitar complexidade acidental na infraestrutura de dados."*

E a separação não é confiança no desenvolvedor: `ehr_app` não tem `USAGE` no
schema `pharmacy`, não há concessão cruzada nenhuma, e cada migration é
aplicada pelo role dono do schema que ela toca — nunca por superusuário.

**O preço desta decisão, que um leitor atento nota e que esconder custaria mais
do que render:** uma instância é um **domínio de falha compartilhado**. O banco
cair derruba os três serviços, o que enfraquece o condutor "confiabilidade"
deste mesmo README. A separação física fica **modelada** no passo 6 do
documento de arquitetura, com o gatilho nominal que a justificaria — escala
independente, RPO/RTO diferentes por serviço, exigência regulatória de
residência de dados ou contenção medida em nível de instância.

## Estrutura

Monorepo com **Yarn 4 Workspaces**. A escolha é deliberada: monorepos são
conteúdo do Módulo 1 (Unidade 3), e o Yarn Workspaces é uma das duas
ferramentas citadas nominalmente ali.

Os dois ganhos que a disciplina atribui ao monorepo ficam **verificáveis**, não
afirmados:

1. **Alterar um contrato compartilhado e os consumidores no mesmo commit.**
   <!-- monorepo:contract-change --> `8d572f40c925af06ae9eee59187114658f280c0c`
   é o commit: ele acrescenta `already_applied` ao `pharmacy.proto` e muda o
   servidor da Farmácia e o cliente do Prontuário junto. O campo é obrigatório
   no tipo de fio, então acrescentá-lo **quebrou o build** no consumidor que
   ainda não tinha sido atualizado —
   `TS2741: Property 'already_applied' is missing` —, e o `yarn build` é um
   `tsc --noEmit` só, na raiz, cruzando o contrato e os dois lados numa
   execução. `scripts/monorepo-gains.spec.ts` confere a citação contra a
   história do git: o commit existe e tocou os três arquivos.
2. **Versão uniforme de dependências de terceiros.**
   `yarn check:dependency-versions` varre todo `package.json` do workspace e
   falha se a mesma dependência aparecer em duas faixas. Tem lista de exceções
   explícita — e **exceção que não suprime nada também é falha**, para a lista
   não virar o lugar onde se põe o que incomoda. A fixture negativa que o faz
   ficar vermelho está em `scripts/fixtures/dependency-versions/`.

```
apps/gateway/           → a ÚNICA entrada: token, RBAC por recurso, auditoria, TLS, circuit breaker
apps/ehr/               → prontuário: REST, prescrição em forma DDD, reações da coreografia
apps/pharmacy/          → farmácia: estoque, reserva, dispensação, compensações, servidor gRPC
apps/laboratory/        → laboratório: exames e laudos, REST, GraphQL e WebSocket
apps/orchestrator/      → o MEDIADOR: o único processo que conhece a sequência dos passos
apps/readmodel/         → o LADO DE LEITURA: projeção, journal e o histórico do paciente em UMA leitura
packages/contracts/     → .proto de prescrição e compensação, e os eventos das duas variantes
packages/security/      → a ÚNICA fonte de decisão: JWT, política RBAC, trilha de auditoria, TLS
packages/domain/        → agregado Prescription, portado do clean-vs-ddd
packages/messaging/     → outbox, inbox, sessão de broker, dead-letter, relógio injetado
packages/persistence/   → migrations, roles, runner que aplica como cada role
packages/saga/          → os 7 passos, o log, as duas variantes e o injetor de falha
benchmark/              → o custo da autonomia de dados E a resolução dele, medidos lado a lado
e2e/                    → os serviços exercitados de fora, em processos separados
scripts/                → guardas: dependência uniforme, rastreabilidade, prosa, origem, cobertura do compilador
docs/arquitetura/       → o documento em 13 passos, um arquivo por passo
frontend/               → ainda não existe
```

**As regras de dependência são configuração, não acordo.** Dez regras em
`.dependency-cruiser.js`, cada uma com uma fixture negativa sobre a qual ela
**tem** de disparar. **A décima nasceu na Fase 3** e é de segurança:
`nothing-outside-tests-uses-the-test-issuer` impede que código de produção
alcance o par de chaves do emissor local — é o que o plano manda o CI fazer, e
o modo de falha que ela pega é as duas raízes de confiança virarem uma sem que
nada fique vermelho. **Duas nasceram na Fase 2 e são as mais importantes do
repositório**, porque elas impõem a diferença entre as duas variantes:

- **`only-the-orchestrator-knows-the-sequence`** — nenhum serviço, e nenhum
  arquivo da coreografia, pode ALCANÇAR `packages/saga/orchestration/`. É o que
  torna "nenhum componente conhece a sequência" uma propriedade verificada
  sobre o grafo de imports em vez de uma frase num diagrama.
- **`compensation-specs-do-not-use-the-in-process-bus`** — a decisão D4 do
  plano por extenso: nenhum teste de compensação pode passar por um barramento
  em processo. Coreografia sobre `EventEmitter` não é o padrão Broker; é
  chamada de função, e um teste assim provaria que uma função chama outra.

As duas são de **alcançabilidade**, não de import direto, porque o caminho real
não seria um import direto — seria um barril no meio. E as duas foram
confrontadas com a mutação que as derruba: um serviço importando a sequência, e
um spec de compensação importando o barramento. A segunda **passou verde na
primeira tentativa**, por dois motivos somados, e o conserto está em
`scripts/dependency-rules.spec.ts`: hoje um import do workspace que não resolve
é build vermelho, porque uma aresta que não entra no grafo é uma regra que
nunca dispara.

<!-- traceability:domain.prescription --> O `packages/domain/` é **portado**, não reescrito: cada arquivo carrega um cabeçalho `// origem: clean-vs-ddd@<sha> ...` e `scripts/check-domain-origin.ts` compara o conteúdo, byte a byte, com o arquivo do irmão no SHA pinado. Escrever código novo dentro de `packages/domain/src` deixa o guarda vermelho — é o que faz "o modelo produzido lá roda aqui" (§6.1) significar alguma coisa.

## Documento de arquitetura

Este é o repositório que carrega o artefato completo: o **documento de arquitetura em 13 passos** do Capítulo 12 do livro da disciplina.

**Ele é escrito durante, não no fim.** Os passos 1 a 4 são *entrada* — são as
decisões que o código obedece — e por isso estão prontos agora. Os passos 5 a 10
descrevem componentes e são escritos na fase que constrói aquilo que eles
descrevem; escritos no fim, seriam reconstrução, e reconstrução é como diagrama
e sistema começam a divergir. Os passos 11 a 13 só fazem sentido com o sistema
inteiro à vista.

Situação por passo: [`docs/arquitetura/index.md`](docs/arquitetura/index.md).

## Como rodar

Pré-requisitos: Node 24, Docker, e **Yarn 4 pelo Corepack** — `corepack enable`.
**Nunca `npm install`, nunca `npx`**; o CI falha se um `package-lock.json`
aparecer no diff.

```bash
yarn install --immutable
docker compose up -d --build --wait   # dez serviços: nove de pé e o `tls`, que termina
yarn db:migrate                       # idempotente; roda de novo sem reaplicar nada
yarn test                             # inclui os testes contra o banco e o broker de verdade
yarn build                            # tsc --noEmit sobre todos os workspaces
yarn lint:deps                        # as dez regras de dependência, com as fixtures
yarn evidence:denied-join             # a evidência do problema, impressa
yarn evidence:trust-roots             # as duas raízes de confiança, contra o Keycloak de verdade
yarn demo:gateway                     # o fluxo autenticado ponta a ponta, com token real
yarn benchmark:patient-history        # o problema E a solução, medidos lado a lado
yarn demo:readmodel                   # a inconsistência, a convergência e o reprocessamento, ao vivo
```

> **O `tls` é um container que TERMINA, e isso é esperado.** Ele roda uma vez,
> escreve uma CA interna e seis certificados em `./.tls`, e sai. Os outros o
> esperam com `service_completed_successfully`. `./.tls` está no `.gitignore`:
> certificado carrega data de validade dentro e quebraria o repositório sozinho
> em algum mês.

**As portas dos serviços não são publicadas ao host no perfil padrão**, e isso é
parte da demonstração: "o gateway é a única entrada" (§7.5) vira um comando que
falha, com a outra metade ao lado — a 4000, que **responde**.

```
$ docker compose ps --format "table {{.Service}}	{{.Status}}	{{.Ports}}"
SERVICE        STATUS                    PORTS
ehr            Up 24 seconds (healthy)
gateway        Up 6 seconds (healthy)    0.0.0.0:4000-4001->4000-4001/tcp
keycloak       Up 31 seconds (healthy)   0.0.0.0:4080->8080/tcp
laboratory     Up 24 seconds (healthy)
orchestrator   Up 18 seconds (healthy)
pharmacy       Up 24 seconds (healthy)
postgres       Up 32 seconds (healthy)   0.0.0.0:45432->5432/tcp
rabbitmq       Up 32 seconds (healthy)   0.0.0.0:45672->5672/tcp
readmodel      Up 24 seconds (healthy)

$ for port in 4010 4020 4021 4030 4032 4033 4040 4050; do curl -s --max-time 4 "http://localhost:$port/health"; done
port 4010 did not connect (curl exit=7)
port 4020 did not connect (curl exit=7)
port 4021 did not connect (curl exit=7)
port 4030 did not connect (curl exit=7)
port 4032 did not connect (curl exit=7)
port 4033 did not connect (curl exit=7)
port 4040 did not connect (curl exit=7)
port 4050 did not connect (curl exit=7)

$ curl -s --max-time 10 --cacert ./.tls/internal-ca.crt https://localhost:4000/health
{"service":"gateway","status":"up"}

$ curl -s --max-time 10 https://localhost:4000/health          # sem a CA interna
curl: (60) SEC_E_UNTRUSTED_ROOT — A cadeia de certificação foi emitida por uma
autoridade que não é de confiança.
```

**Sem a segunda metade, "os serviços não publicam porta" passaria verde numa
plataforma que não subiu** — e é por isso que o CI confere as duas.

> **No Windows, acrescente `--ssl-no-revoke`.** O `curl` que vem com o Windows
> usa o schannel, que tenta conferir revogação e não consegue para uma CA
> privada — ele falha com `schannel: the revocation status is unknown` mesmo
> com o `--cacert` certo. É particularidade do cliente, não do servidor: no CI
> (Ubuntu, curl sobre OpenSSL) o comando acima roda como está.

Para alcançá-los do host — `yarn demo:saga` precisa disso — há a sobreposição
de desenvolvimento, que muda **duas** coisas: ela publica as portas e **liga o
injetor de falha**.

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build --wait
yarn demo:saga            # as duas variantes, e a compensação
yarn demo:prescription    # a mesma saga coreografada, narrada passo a passo
yarn demo:laboratory      # a visão composta em GraphQL e o empurrão no WebSocket
```

**`yarn demo:gateway` é o contrário: ele roda contra o perfil PADRÃO**, porque o
que ele mostra é que os serviços não respondem e a 4000 responde. Rodá-lo com a
sobreposição de pé faz a prova do passo 6 dele deixar de ser feita, e ele diz
isso na saída em vez de passar verde.

### O fluxo OIDC, à mão

O Keycloak sobe na **4080** com o realm `hospital` importado de
`env/keycloak/hospital-realm.json`. Console de administração em
`http://localhost:4080` (`admin`/`admin`), e quatro usuários de fixture — a
senha é igual ao nome de usuário, de propósito, porque uma senha "forte" aqui
sugeriria que ela protege alguma coisa:

| Usuário | Papel | Reivindicações |
|---|---|---|
| `dr.alves` | `physician` | `practitioner_id=CRM/MG 100001`, `patients_under_care=["PAT-0001"]` |
| `dr.bueno` | `physician` | `practitioner_id=CRM/MG 100002`, `patients_under_care=["PAT-0002"]` |
| `farm.costa` | `pharmacist` | `practitioner_id=CRF/MG 200001` |
| `pac.duarte` | `patient` | `patient_id=PAT-0001` |

```bash
TOKEN=$(curl -s -X POST http://localhost:4080/realms/hospital/protocol/openid-connect/token   -d grant_type=password -d client_id=hospital-gateway   -d username=dr.alves -d password=dr.alves | sed -E 's/.*"access_token":"([^"]+)".*//')

curl -s --cacert ./.tls/internal-ca.crt -H "Authorization: Bearer $TOKEN"   https://localhost:4000/patients/PAT-0001/exams

curl -s --cacert ./.tls/internal-ca.crt -H "Authorization: Bearer $TOKEN"   https://localhost:4000/patients/PAT-0002/exams     # 403: não é paciente dele
```

**A `KC_HOSTNAME` fixa o `iss`.** Sem ela, o emissor escrito no token seria o
endereço pelo qual o token foi pedido — `localhost:4080` para quem pede do host
e `keycloak:8080` para quem pede de dentro da rede —, e o gateway recusaria
metade dos tokens do próprio realm. Com ela, o `iss` é sempre o do host, e o
gateway busca o JWKS pelo **nome de serviço**, que é outro endereço e **não
precisa coincidir**: um diz quem emitiu, o outro diz onde a chave mora.

Ela é uma sobreposição e não um perfil porque um perfil do Compose seleciona
**serviço**, não mapeamento de porta: fazer com perfil exigiria declarar `ehr`
duas vezes, e as duas subiriam contra o mesmo banco.

**O injetor de falha fica atrás de `HOSPITAL_FAULT_INJECTION`, e no arquivo
padrão ele está instalado e inerte.** Os três limites de transporte — o
interceptor do servidor gRPC, o gancho do servidor JSON e o middleware do
consumidor AMQP — estão sempre no caminho da requisição de verdade,
consultando um plano que, desligado, responde sempre "não falhe". É essa
igualdade entre os dois mundos que faz o controle negativo de cada cenário de
compensação diferir em **uma** variável de ambiente e em mais nada.

> **`yarn benchmark:patient-history` REINICIA O BANCO.** Cada fase da medição
> devolve o Postgres ao estado em que as migrations o deixaram, sequências
> incluídas, e esvazia as filas da saga — é o que torna duas execuções
> idênticas. Ele sobe a sua própria cópia dos três serviços, em portas próprias,
> e usa um prefixo de topologia próprio para não disputar mensagens com a
> instância do compose. **A suíte de saga faz o mesmo**, com um terceiro
> conjunto de portas e um terceiro prefixo, e sobe também o mediador.

Os testes de persistência **falham** se o Postgres não estiver de pé — eles não
se desligam sozinhos. Um teste de integração que vira `skip` quando a
infraestrutura falta é como uma suíte fica verde com o servidor quebrado.

**As credenciais em `env/credentials.env` são versionadas de propósito.** São
fixtures de uma plataforma de dados sintéticos; não há vault, não há rotação,
não há segredo por ambiente, e isso está declarado aqui em vez de parecer um
descuido.

## Origem acadêmica

- Módulo 2 — **Unidade 3**, exercício de integração hospitalar (cenário base deste repositório)
- Módulo 2 — **Unidade 4**, microsserviços, governança descentralizada, SAGA, CQRS, resiliência
- Módulo 2 — **Capítulo 12** do livro, documentação de arquiteturas
- Módulo 1 — **Unidade 3**, micro frontends e monorepos

## Relação com os outros repositórios

Este é o repositório de aplicação. Ele **consome as decisões** tomadas nos três labs:

- [`api-styles-lab`](https://github.com/lu-fragoso/api-styles-lab) → justifica o estilo de API de cada fluxo. As três citações estão na tabela acima, com o SHA pinado e conferidas contra a fonte pelo CI.
- [`clean-vs-ddd`](https://github.com/lu-fragoso/clean-vs-ddd) → é a origem do agregado `Prescription`, portado com verificação de deriva.
- <!-- traceability:frontend.integration-form --> A forma de integração do front-end será escolhida **por critério deste contexto** — o shell precisa hospedar React e Vue, o deploy de um MFE não pode exigir rebuild do shell, e a equipe é uma só. O lab correspondente tem três dos seis artefatos construídos e nenhum ADR, e o plano dele declara que o ADR vai delimitar contexto em vez de eleger um. Não há forma eleita para citar, e este README não finge que há.

## Marcos

Sistema distribuído tem apetite infinito, e inacabado vale menos que um lab
pequeno e fechado. Cada marco abaixo é **entregável sozinho**.

| Marco | Entrega | Estado |
|---|---|---|
| **1 · Fundação** | Monorepo, persistência com roles imposta, contratos do núcleo, documento passos 1–4, CI | **Entregue — tag `m1`** |
| **2 · Núcleo transacional · MVP** | EHR + Farmácia + SAGA nas duas variantes, a matriz de compensação, a DLQ e a medição de depurabilidade | **Entregue — tag `m2`** |
| **3 · Integração** | Laboratório + os 4 estilos aplicados + Gateway com autenticação | **Entregue — tag `m3`** |
| **4 · Leitura e apresentação** | CQRS + micro frontends + trilha de auditoria de leitura | **Em andamento** — o CQRS está construído e medido; faltam os micro frontends |
| **5 · Documento completo** | Passos 11–13 e fechamento | Não iniciado |

### Detalhamento do Marco 1

- [x] **M1** — Documento de arquitetura, passos 1 a 4 (negócio, condutores, estilo, plataforma)
- [x] **M1** — Workspace Yarn 4 com guarda de versão uniforme de dependência e fixture negativa
- [x] **M1** — Um schema e um role por serviço, sem concessão cruzada, com o `JOIN` negado pelo banco
- [x] **M1** — Trilha de auditoria append-only imposta por `REVOKE`, com dono separado dos serviços
- [x] **M1** — Contratos do núcleo transacional: `.proto` de prescrição e os quatro eventos do caminho feliz
- [x] **M1** — Agregado `Prescription` portado do `clean-vs-ddd` com verificação de deriva
- [x] **M1** — Rastreabilidade mecanizada entre repositórios e guarda de prosa com âncoras
- [x] **M1** — `docker-compose.yml` com Postgres e RabbitMQ pinados por digest
- [x] **M2** — EHR e Farmácia, cada um com sua base lógica, em processos separados
- [x] **M2** — Outbox transacional, inbox com deduplicação e o caminho feliz ponta a ponta
- [x] **M2** — O artefato do problema da §7.3, commitado três fases antes da solução
- [x] **M2** — SAGA de prescrição em coreografia e em orquestração, sobre os mesmos sete passos
- [x] **M2** — Injeção de falha no limite de transporte, por plano explícito chaveado por `sagaId`
- [x] **M2** — Dead-letter queue para a compensação que falha, com a saga não concluída
- [x] **M2** — A matriz de dez cenários de compensação, com as três asserções em cada um
- [x] **M2** — Idempotência por reentrega explícita, independência de ordem e concorrência pela última unidade
- [x] **M2** — `benchmark/saga-debuggability/` e o ADR-002 com os números ancorados
- [x] **M3** — Laboratório com exames e laudos, schema e role próprios
- [x] **M3** — GraphQL na 4032 para a visão composta, nascendo com DataLoader por requisição
- [x] **M3** — WebSocket na 4033 para "resultado pronto", esperado por evento e nunca por `sleep`
- [x] **M3** — A terceira coluna do `benchmark/patient-history/`, com o fan-out atravessando três serviços
- [x] **M3** — Gateway com OAuth 2.0 / JWT, RBAC por recurso, TLS, auditoria de leitura e circuit breaker
- [x] **M3** — Matriz de conformidade entre REST, gRPC, GraphQL e WebSocket, com divergência como falha
- [x] **M3** — Keycloak no compose, emissor local na suíte, e a prova de que as duas raízes diferem
- [x] **M3** — ADR-003 (lógico × físico) e ADR-004 (Yarn 4 + `node-modules`)
- [x] **M3** — Documento de arquitetura, passos 6, 9 e 10
- [x] **M4** — CQRS: schema `readmodel` com role próprio, projeção consumindo do broker, histórico completo em uma leitura
- [x] **M4** — O teste que prova a inconsistência: atrasado logo após a escrita, convergindo só quando o consumidor é acionado
- [x] **M4** — Reprocessamento: a projeção reconstruída do zero devolve o mesmo modelo, com a tabela esvaziada no meio
- [x] **M4** — A segunda coluna do `benchmark/patient-history/`, com o `fan_out` continuando executável ao lado
- [x] **M4** — Auditoria de leitura estendida ao modelo de leitura, com a negação registrada
- [x] **M4** — ADR-005 (CQRS) e os passos 5 e 7 do documento reabertos e fechados
- [ ] **M4** — Micro frontends
- [ ] **M5** — Documento de arquitetura passos 11 a 13

## Decisões adiadas, e o que isso custa agora

Adiar conscientemente é o *last responsible moment*; adiar e esquecer é dívida.
Este registro é a diferença, e ele **reverte status** quando a entrega para
antes da fase que o resolveria.

| Item | Estado hoje |
|---|---|
| **Autenticação e autorização** | **Endereçada na Fase 3.** Era a dívida que o `api-styles-lab` **e** o `micro-frontends-4-ways` adiaram para cá, e ela foi paga: validação RS256 contra JWKS com os dez casos negativos construídos, RBAC no nível do **recurso** com 90 casas enumeradas, cobertura de política sobre as 17 superfícies registradas, matriz de conformidade entre os quatro transportes, auditoria de leitura síncrona e fail-closed, TLS na borda e para os serviços, e circuit breaker por contagem. **O que continua em aberto está nas três linhas abaixo**, nomeado, em vez de escondido atrás da palavra "autenticação" |
| **mTLS, e duas raízes de certificação** | **Em aberto.** O servidor apresenta certificado, o cliente não: o gateway é autenticado pelos serviços pela REDE — eles não publicam porta — e não por certificado de cliente. E a mesma CA interna assina a borda e os serviços; em produção seriam duas raízes. Modelado no [passo 9](docs/arquitetura/09-seguranca.md), com o gatilho: a primeira ponta exposta fora da rede do compose |
| **Gestão de segredo, e identidade federada** | **Em aberto, e declarado.** Segredos vivem em variável de ambiente do compose, versionada. O realm do Keycloak é fixture: sem federação, sem política de senha, sem MFA, sem rotação operacional de chave — só validação ciente de `kid`, que é o mecanismo, não a operação |
| **Política de rede entre serviços** | **Em aberto.** "O gateway é a única entrada" é propriedade de **publicação de porta**, não de firewall: qualquer processo dentro da rede do compose alcança qualquer serviço. Fechar isso é política de rede, e ela não existe aqui |
| **Estado compartilhado entre micro frontends** | **Em aberto.** É o item que a §5.7 do lab irmão adiou para cá; chega na Fase 5 |
| **Consistência eventual do modelo de leitura** | **Endereçada na Fase 4, e o preço está publicado.** O modelo fica atrasado, o atraso é contado em EVENTOS e nunca em milissegundos, e o benchmark recusa publicar se ele for zero logo após a escrita. O que continua em aberto é o **daemon**: a projeção é acionada por chamada, nunca por temporizador — e isso é limitação E condição da demonstração, porque um consumidor permanente faria a prova da inconsistência virar uma corrida |
| **Reprocessar sem o journal próprio** | **Em aberto, e estrutural.** O reprocessamento reconstrói do journal que o modelo de leitura guarda; reconstruir SEM ele exigiria que os três serviços republicassem, e nada aqui faz isso. `readmodel_app` não alcança o outbox de serviço nenhum — é a fronteira do repositório aparecendo no custo do CQRS, e o preço dela é dado duplicado em três lugares |
| Latência medida neste repositório | <!-- traceability:measurement.latency --> Em aberto, e **ainda não medido**: é o único caminho para a palavra "latência" entrar numa justificativa daqui, e o artefato que a sustentaria seria `benchmark/latency/results.json`, amostrado e declaradamente fora do guarda de `git diff` |
| **DLQ para mensagem envenenada** | **Construída na Fase 2.** As filas dos dois serviços são declaradas com `x-dead-letter-exchange`, e uma compensação que esgota as tentativas pinadas é recusada sem requeue — o BROKER a roteia para a DLQ. O que continua em aberto é o outro lado: **nada consome a DLQ**, e tirar uma mensagem de lá é trabalho humano |
| **Agendador que aciona o relay** | Em aberto. O `pump` é chamado, nunca agendado. Em produção viria de um agendador ou de um consumidor permanente; aqui não há daemon, e um temporizador no container faria a saída colada acima depender de relógio |
| Separação física dos bancos | Modelada no passo 6, com gatilho nomeado. Construída: não |
| Serviço de Agendamento | Extensão futura. Nada neste repositório depende dele |
| Relação "sob responsabilidade" como consulta | **Em aberto, e o gatilho foi alcançado SEM a mudança ser feita.** Ela continua sendo uma reivindicação do token (`patients_under_care`), porque `gateway_app` não enxerga o schema `ehr`. A Fase 3b declarou que o schema `readmodel` seria o gatilho; ele existe, e a mudança **não** foi feita — autorizar sobre dado atrasado por construção faria revogar uma responsabilidade depender de o consumidor ter sido acionado, e isso é modo de falha de segurança. O gatilho ganhou a condição que faltava: ele vale quando houver projeção SÍNCRONA. Ver [`docs/adr-005-cqrs.md`](docs/adr-005-cqrs.md) |
| Posse de recurso sem custo de rede | **Em aberto, e é o preço do ADR-003.** Para decidir `GET /exams/:id` o gateway pergunta ao serviço dono por uma rota interna, porque não pode consultar o banco dele. Uma chamada a mais por recurso identificado. Mesmo gatilho da linha acima — e `gateway_app` continua sem `USAGE` em `readmodel`, de propósito |
| LGPD além da trilha de auditoria | **Fora, e declarado.** Ver abaixo |

**Sobre LGPD, com estas palavras:** a trilha de auditoria de acesso é **um dos
controles que a LGPD exige**. Este repositório não é, não será e não alega ser
*conforme à LGPD*: consentimento, direitos do titular, retenção, anonimização e
resposta a incidente não existem aqui.

## Explicitamente fora de escopo

Não é um EHR de verdade. Sem Kubernetes — `docker compose` basta, e k8s seria um segundo projeto. Sem lógica clínica além do que a demonstração exige. Sem capricho de UI: o front existe para provar integração, não design. Sem teste de carga, sem partição de rede, sem service mesh, sem tracing distribuído com ferramenta externa.

## Stack

TypeScript 7 · PostgreSQL 17.12 · RabbitMQ 4.4.2 · **Keycloak 26.4** · Kysely · gRPC (`@grpc/grpc-js`) · `amqplib` · GraphQL (`@apollo/server` 5 + `graphql` 16, esquema-primeiro, com `dataloader`) · WebSocket (`ws`) · Yarn 4 Workspaces · Vitest · Docker Compose — e, a partir da Fase 5, React · Vue.

**A validação de token não usa biblioteca de JWT.** Ela é `node:crypto` em
`packages/security/src/jwt.ts`, e a escolha é deliberada: as duas formas
clássicas de contornar um verificador — `alg: none` e HS256 com a chave pública
como segredo — são **o verificador obedecendo ao cabeçalho do token**, e
escrever as trinta linhas que recusam isso por construção é mais honesto, num
repositório que demonstra arquitetura, do que confiar numa opção de
configuração de terceiro. O custo está declarado: rotação por `kid` e cache de
JWKS também são escritos aqui, e os dois têm teste.

**Sobre o NestJS, e esta é uma correção em relação ao que este README dizia
antes.** Ele estava listado na stack desde antes do primeiro commit de código e
**não é usado**. A borda HTTP é `node:http`, e a decisão está escrita por
extenso no [passo 5](docs/arquitetura/05-visualizacao-logica.md): são onze rotas
somadas entre os três serviços, o repositório roda TypeScript 7 sem passo de
build (e a regra do projeto é resolver sem o pacote, nunca rebaixar o
TypeScript), e o benchmark da §7.3 conta bytes de resposta. O custo — roteamento
e tratamento de erro escritos à mão — está declarado, e a revisão natural era o
**Gateway**: é lá que autenticação, RBAC, auditoria e circuit breaker dão
conteúdo ao argumento do framework.

**A revisão aconteceu na Fase 3, e a resposta continua sendo não.** O argumento
passou a ter conteúdo — o gateway tem DI de verdade a fazer, quatro frontes e
tratamento de erro em quatro vocabulários. O que decidiu foi a mesma regra de
sempre: os pacotes do NestJS declaram `typescript ^5.x`/`^6.x`, este
repositório roda TS 7 **sem passo de build**, e a regra herdada do
`api-styles-lab` é *resolver sem o pacote, nunca rebaixar o TypeScript*.
Trazê-lo exigiria ou rebaixar o compilador ou aceitar um par de versões
divergente na borda de segurança — as duas piores do que escrever o roteador.
A decisão está no [passo 5](docs/arquitetura/05-visualizacao-logica.md) e no
topo de `apps/gateway/src/service.ts`.

**O Laboratório manteve a mesma borda, e isso tem uma consequência que vale
registrar.** O plano desta fase traz uma lição do lab irmão: num contêiner
NestJS, **um gateway de WebSocket só é descoberto se registrado pela classe** —
`useFactory` faz o metatype do provider ser a função fábrica, nenhum handler é
montado e o `upgrade` responde 404, sem erro no boot. **A exceção não se aplica
aqui**, porque não há contêiner de DI: toda dependência é construída e passada à
mão na raiz de composição do serviço. Isso está comentado em
`apps/laboratory/src/websocket-server.ts` junto com o gatilho para ela voltar a
valer — o dia em que o Gateway nascer sobre NestJS e expuser WebSocket.

**O gatilho foi alcançado pela metade na Fase 3, e por isso a exceção continua
não se aplicando.** O Gateway nasceu **e** expõe WebSocket — mas não sobre
NestJS, pelo motivo do parágrafo anterior. Continua não havendo contêiner de
DI, continua não havendo fábrica de provider, e a dependência do fronte de
notificação chega por parâmetro: se não chegasse, o TypeScript recusaria a
chamada. O gatilho fica registrado onde estava, agora com a metade dele riscada.
