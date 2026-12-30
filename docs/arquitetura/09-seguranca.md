# Passo 9 — Segurança

**Situação: pronto.** Escrito na Fase 3, que é a fase em que a segurança
existe. A §8 do spec adiou autenticação de **dois** repositórios para este;
este passo é onde essa dívida é paga, e onde o que **não** foi pago fica
escrito com essas palavras.

A linha deste documento inteiro: **o que é construído e sob teste, e o que é
demonstração declarada.** Um passo de segurança que não faz essa separação é
uma lista de intenções.

---

## A forma: um ponto de decisão, quatro pontos de aplicação

```
                     packages/security
                     ┌────────────────────────────────┐
                     │ verifyAccessToken  (RS256/JWKS)│
                     │ decide(subject, resource, …)   │
                     │ PostgresAuditTrail             │
                     └───────────┬────────────────────┘
                                 │   a MESMA função
          ┌──────────────┬───────┴───────┬──────────────┐
          │              │               │              │
     REST (4000)   GraphQL (4000)  WebSocket (4000)  gRPC (4001)
          │              │               │              │
          └──────────────┴───────┬───────┴──────────────┘
                                 ▼
                    ehr · pharmacy · laboratory · orchestrator
                    (sem porta publicada, TLS com a CA interna)
```

`packages/security` é um **pacote** e não um middleware do gateway, e a decisão
D5 do plano diz por quê: a quarta falha que este projeto já cometeu foi
**superfície divergindo entre transportes**. No repositório irmão ela foi
barata (`limit: -5` devolvia 195 itens no gRPC e 400 no REST); aqui ela seria
de segurança — o mesmo recurso exposto por REST e por GraphQL, com o RBAC
cobrindo um e não o outro. **A forma de não cometê-la é não haver uma segunda
regra para divergir.**

---

## Construído, e sério

### Validação de token: RS256 contra JWKS

Caminho de produção, em `packages/security/src/jwt.ts`. Ele confere assinatura,
`iss`, `aud`, `exp`, `nbf`, `kid`, e rotação de chave é suportada por `kid` —
o JWKS publica mais de uma chave e o cabeçalho diz qual.

**O algoritmo é decidido pelo verificador, nunca pelo token.** `RS256` é
comparado como literal **antes** de qualquer outra coisa, e o `kid` só é
resolvido depois. As duas formas clássicas de atravessar um verificador ingênuo
são a mesma falha — deixar o cabeçalho escolher como ele é conferido — e as
duas têm teste que **constrói o token de verdade**:

| Caso negativo | Como é construído | Recusa |
|---|---|---|
| Assinatura inválida | assinado com a chave X, declarando o `kid` de A | `invalid_signature` |
| `alg: none` | token literal de três segmentos, o terceiro vazio | `unsupported_algorithm` |
| HS256 com a chave pública como segredo | HMAC-SHA256 sobre o cabeçalho e o corpo, usando o PEM público | `unsupported_algorithm` |
| Token expirado | emitido por um relógio injetado uma hora antes | `expired` |
| `nbf` no futuro | deslocamento positivo, com controle do lado de lá | `not_yet_valid` |
| `aud` errado | outro cliente no `aud` | `wrong_audience` |
| `iss` errado | outro emissor | `wrong_issuer` |
| `kid` desconhecido | assinado pela chave que o JWKS não publica | `unknown_key` |
| Corpo adulterado após a assinatura | papel trocado no payload, assinatura mantida | `invalid_signature` |
| Malformado | não-base64url, não-JSON, número errado de segmentos | `malformed` |

**As asserções são sobre o CÓDIGO da recusa, nunca sobre a frase** — mesma
regra do `42501` do Postgres: mensagem muda com redação, e um teste que assere
mensagem fica vermelho numa melhoria de texto e verde numa troca de
comportamento.

**Sem tolerância de relógio.** Verificadores costumam aceitar alguns segundos
de folga em `exp` e `nbf`. Aqui não há: o relógio é **injetado**, a suíte usa um
contador, e uma folga faria o teste de expiração depender de qual lado do
limite o contador caiu. O custo está declarado — em produção, relógios
dessincronizados entre emissor e gateway produziriam recusas — e o gatilho para
introduzir folga é um emissor fora do mesmo host.

### RBAC no nível do recurso, não só na rota

Três papéis — `physician`, `pharmacist`, `patient` —, quatro recursos —
`patient_record`, `prescription`, `exam`, `pharmacy_command` —, duas ações e
**três relações**: `self`, `under_care`, `none`.

A relação é o que separa "RBAC na rota" de "RBAC no recurso". Sem ela,
`GET /patients/PAT-0002` seria idêntico a `GET /patients/PAT-0001` para um
médico — que é exatamente a negação que a §7.5 chama de *"a que todo mundo
esquece"*.

A matriz é **dado, não código**, e por isso pode ser enumerada:
`packages/security/src/policy.spec.ts` percorre **as 72 casas** (3 × 4 × 2 × 3)
e compara com uma tabela literal escrita à mão. A tabela **não é derivada das
regras** — derivá-la faria o teste comparar a implementação consigo mesma.

**Negar é o padrão por construção.** Não há `else { return allow }` em lugar
nenhum: a decisão é "existe uma regra que permite?", e a ausência de regra é
negação.

**De onde vem a relação, e o que isso custa.** "Sob sua responsabilidade" vem
de uma **reivindicação do token** (`patients_under_care`), não de uma consulta.
O motivo é a §7.4 cobrando o preço dela: o gateway conecta como `gateway_app`,
que não enxerga o schema `ehr`. O custo é real e está escrito — uma lista
dentro do token não escala, e revogar uma responsabilidade exige esperar o
token expirar. **O gatilho para trocar isto por uma consulta é o modelo de
leitura da Fase 4**, que vive no schema `readmodel`, que não é de serviço
nenhum.

### A posse de um recurso identificado custa uma chamada

Para `GET /exams/:id` o gateway precisa saber de quem o exame é — e **não pode
perguntar ao banco**. Ele pergunta ao serviço dono, por uma rota interna
(`GET /internal/ownership/exams/:id`), **antes** de decidir. A rota devolve o
identificador do paciente e **nada do recurso**: devolver o exame seria a
leitura acontecendo antes da autorização.

**Recurso inexistente responde 403, não 404**, e isso é deliberado: se um exame
que não existe respondesse 404 e um de outro paciente respondesse 403, a
diferença entre as duas respostas seria um **oráculo de existência**. Com posse
desconhecida a relação é `none`, e `none` não é concedida a ninguém para exame.
O custo é de usabilidade e está dito.

### Cobertura de política por construção

`apps/gateway/src/policy-coverage.spec.ts` enumera **as 16 superfícies**
registradas — 10 REST, 1 GraphQL, 1 WebSocket e 4 RPCs de gRPC — e falha se
alguma não tiver política vinculada. Três defesas, e as três são necessárias:

1. **A lista é a que o servidor usa.** `gatewayRestRoutes()` é chamada com
   dependências de verdade e as rotas que ela devolve são comparadas com a
   tabela, uma a uma; `matchRoute` — a função de roteamento de produção — prova
   que cada caminho casa com uma URL concreta.
2. **As públicas são uma lista fechada de UMA** (`GET /health`), com o motivo
   escrito por extenso e um piso literal de tamanho. O tipo já impede uma rota
   sem política; o que ele não impede é `{ kind: 'public' }`, que é a forma
   elegante de não ter política.
3. **As RPCs vêm do contrato**, de `PHARMACY_RPC_NAMES`. Uma RPC nova no
   `.proto` aparece e o contador pinado fica vermelho.

E a armadilha que fica para o teste de integração: **uma rota que nunca foi
registrada**. Um 403 esperado e um 404 acidental são indistinguíveis para
`expect(status).not.toBe(200)`. Por isso `gateway.spec.ts` chama **cada uma das
dez rotas** com token autorizado e falha se alguma responder 404, com um
controle do outro lado (um caminho não registrado que **tem** de responder
404).

### Decisão única entre transportes, verificada

`e2e/cross-transport-conformance.spec.ts` roda a mesma matriz contra os quatro
transportes. **Divergência é falha**, e há duas asserções diferentes: cada
transporte contra a **tabela**, e os transportes **entre si**.

O exame é o único recurso exposto por mais de um transporte com a **mesma
leitura por trás** — REST, GraphQL e WebSocket passam todos por
`LaboratoryRepository`. É isso que torna a matriz uma comparação em vez de três
testes.

**E a armadilha que o arquivo fecha: um transporte que não é exercitado.** Uma
matriz em que o GraphQL devolvesse erro de conexão para todo mundo ficaria
verde num teste que só compara negações. Três defesas: **controle positivo por
transporte** (cada um tem de ter pelo menos um `allow`), **contagem de
sondagens pinada**, e a **trilha de auditoria lida depois** — se o gateway
atravessou os três frontes, há linhas com `transport` igual a `rest`, `graphql`
e `websocket`, escritas pelo caminho de produção.

### O WebSocket decide duas vezes

Num transporte requisição-resposta há um momento óbvio para decidir. Aqui há
dois, e ignorar o segundo é o erro clássico:

1. no `subscribe` — "este sujeito pode ler os exames deste paciente?";
2. **em cada empurrão** — porque a política é por recurso, e o conjunto de
   exames de um paciente muda enquanto o socket está aberto. Um laudo emitido
   depois da assinatura é um recurso novo.

Cada empurrão autorizado escreve a **sua própria** linha de auditoria, e o
caminho é fail-closed também ali: se a trilha recusar a escrita, o empurrão não
é entregue e o socket é fechado.

**O token na query string.** `new WebSocket(url)` no navegador não permite
cabeçalho — limitação da API. Então o gateway aceita `?access_token=` além do
`Authorization`. O custo é real e está declarado: token em URL aparece em log
de servidor, em histórico e em `Referer`. **O gatilho** é um ticket de uso
único trocado por HTTP antes do `upgrade`, e ele não está construído.

### GraphQL: lista de consultas permitidas

Autorizar GraphQL por recurso exige saber qual paciente a consulta alcança. A
forma ingênua — ler `variables.patientId` — tem um buraco que não fecha:

```
query { exams(patientId: "PAT-0002") { id } }
variables: { "patientId": "PAT-0001" }
```

O gateway autorizaria `PAT-0001` e o Laboratório serviria `PAT-0002`. As saídas
eram pôr um analisador de GraphQL dentro do gateway, ou aceitar apenas
documentos conhecidos. **Este gateway aceita apenas os dois documentos
publicados em `packages/contracts`, por igualdade de texto** — o padrão de
"persisted queries", e aqui ele é o que amarra variável e documento.

O custo está declarado: o gateway **não é um endpoint GraphQL genérico**, e um
cliente que escreva o seu próprio documento recebe `400 QueryNotAllowed`.

### Trilha de auditoria de LEITURA, síncrona e fail-closed

A oitava armadilha do plano, por extenso: *"trilha que registra tudo menos o
que importa — grava escritas, não grava leituras, e a §7.5 pede justamente
'quem acessou qual prontuário e quando', que é leitura"*. Uma trilha de escrita
sai de graça de qualquer `INSERT` com `recorded_at`; uma de leitura exige um
lugar por onde as leituras passem, e esse lugar é o gateway. **`audit.access_log`
ficou vazia da Fase 0 até esta.**

A ordem dos passos é a decisão:

```
1. autenticar          → 401 se o token não valer (SEM linha: não há sujeito)
2. localizar o recurso → pode custar uma chamada ao serviço dono
3. decidir             → função pura, sem relógio e sem banco
4. AUDITAR             → síncrono, fail-closed: falhou, a requisição cai (503)
5. aplicar             → 403, ou repassar ao serviço
```

**A escrita acontece antes de o serviço ser chamado.** A consequência está
escrita: uma linha de `allow` registra que o acesso foi AUTORIZADO, não que ele
teve sucesso. A troca é deliberada, e a alternativa é pior — auditar depois
significaria que uma leitura chegou ao prontuário e só então se descobriu que a
trilha estava fora do ar.

**Append-only imposto pelo banco:** `REVOKE UPDATE, DELETE`, com `audit_owner`
como dono separado — quem escreve não é quem manda. Há teste que tenta o
`UPDATE` como `gateway_app` e assere `42501`.

**O que não entra na trilha:** o token, nunca; o corpo da resposta, nunca. O
que pode ir para o log de diagnóstico é o SHA-256 truncado do token, que serve
para correlacionar e não serve para se passar por ninguém.

**O sujeito é o `sub` do token, não o nome de usuário**, e isso é deliberado: o
`sub` é estável e o nome muda. O custo está dito — uma linha com
`b3247c1d-6629-4e5d-8e03-1b8f6fcd1e09` precisa do emissor para virar uma
pessoa —, e o que resolveria é gravar os dois, que é o que um sistema de
verdade faria. Aqui a trilha guarda a chave, não a etiqueta.

### TLS na borda e para os serviços

Gerado **na subida**, nunca versionado — certificado carrega data de validade
dentro e quebraria o repositório sozinho em algum mês. Um serviço `tls` do
compose escreve uma CA interna e cinco certificados em `./.tls` e **termina**;
os outros esperam por ele.

Com `HOSPITAL_TLS_DIR` ligado, atendem TLS: a 4000 e a 4001 do gateway, as
4010/4020/4030/4032/4040 dos serviços, a 4021 gRPC da Farmácia e a 4033 do
WebSocket. **Não há meio-termo**: com a variável ausente é texto claro
declarado; com ela presente e o arquivo faltando, o processo **recusa subir**.
"Tenta TLS e serve em claro se não achar" é como um ambiente roda sem
criptografia durante meses.

Os clientes do gateway validam contra a **CA interna** passada explicitamente,
nunca contra o armazém de confiança do sistema — que não conhece essa raiz e
não deve conhecer.

### Entrada única

Ver o passo 6. Os quatro serviços não publicam porta ao host no perfil padrão,
o CI roda o laço de `curl` sobre sete portas e confere que a 4000 responde.

---

## Demonstração, declarada como demonstração

| O quê | O que é, e o que não é |
|---|---|
| **Keycloak** | Dá o fluxo OIDC real para o README mostrar. **Fica fora do caminho de teste por decisão** (§7.5): a suíte usa um emissor local com par de chaves fixo. A divisão é honesta porque o código do gateway é IDÊNTICO nos dois casos — muda só a URL do JWKS |
| **Realm, usuários e senhas** | Fixture versionada em `env/keycloak/hospital-realm.json`. Sem federação, sem política de senha, sem MFA, sem rotação operacional de chave (só validação ciente de `kid`) |
| **Keycloak sem banco próprio** | `start-dev` com H2 dentro do container; o realm é reimportado a cada subida |
| **Segredos** | Variáveis de ambiente do compose, versionadas. Sem vault, sem rotação, sem segredo por ambiente |
| **Uma CA só** | A mesma raiz assina o certificado da borda e os dos serviços. Em produção seriam duas; o gatilho é a primeira ponta exposta fora da rede do compose |
| **mTLS** | **Não existe.** O servidor apresenta certificado, o cliente não. O gateway é autenticado pelos serviços pela REDE — eles não publicam porta — e não por certificado de cliente |
| **Política de rede** | Não existe. Qualquer processo dentro da rede do compose alcança qualquer serviço |
| **Fluxo de autorização OIDC** | O que roda nos scripts é o `password grant`, que é o de cliente de linha de comando. O código de autorização com navegador é da Fase 5 |

### A divisão entre os dois emissores NÃO é um buraco, e há prova

O modo de falha concreto: alguém põe a chave de teste no realm "para facilitar
o desenvolvimento", e a partir daí o token que a suíte assina vale no compose.
As duas raízes viraram uma, e nada fica vermelho.

Três provas, em camadas:

1. **O mecanismo**, sempre, sem Keycloak (`trust-roots.spec.ts`): um gateway
   apontado para outra raiz recusa um token da fixture com `unknown_key` — e
   **aceita** um assinado por aquela raiz. O controle é a segunda metade: sem
   ele, "recusou" poderia significar "este gateway recusa tudo".
2. **A configuração**, sempre: o emissor configurado em `env/host.env` não é o
   emissor local, e nenhum arquivo de ambiente carrega material da chave de
   fixture.
3. **Contra o Keycloak de verdade** (`yarn evidence:trust-roots`): o JWKS REAL
   do realm não publica a chave da fixture; um token da fixture é recusado com
   `unknown_key`; um token do realm é aceito pela mesma fonte (o controle); e o
   **espelho** — um token do realm contra o JWKS da suíte — também é recusado.

E o guarda que impede o atalho: a regra
`nothing-outside-tests-uses-the-test-issuer` do `dependency-cruiser`, de
**alcançabilidade**, com fixture negativa. É por isso que
`@hospital/security/testing` é um subcaminho e não parte do índice do pacote.

### LGPD, com estas palavras

A trilha de auditoria de acesso é **um dos controles que a LGPD exige**. Este
repositório **não é, não será e não alega ser conforme à LGPD**: consentimento,
direitos do titular, retenção, anonimização e resposta a incidente não existem
aqui.

### OWASP de front-end

Fora, pela §11. Entra como extensão declarada se a Fase 5 tiver fôlego —
`yarn npm audit` no CI e sanitização de entrada —, nunca como promessa
antecipada.

---

## Circuit breaker, e por que ele está no passo de segurança

Porque ele é o que impede o gateway de virar o amplificador de falha da
plataforma: um serviço lento, com a única entrada chamando-o sem limite, leva
junto todas as requisições que passam por ali.

**Por contagem, nunca por taxa.** Uma taxa precisa de janela, e janela precisa
de tempo — o que traria relógio de parede para dentro da regra de abertura.
Contagem de falhas **consecutivas** é decidível sem tempo nenhum; o único lugar
onde o tempo entra é quanto o circuito fica aberto, e esse tempo vem do
**`Clock` injetado**. Por isso o teste do meio-aberto é um contador avançando,
não um `sleep`.

**O que é falha:** o serviço não responder, ou responder 5xx. Um `403` ou um
`404` são respostas — o serviço está de pé e disse não. Um breaker que contasse
4xx abriria porque alguém digitou um identificador errado.

A asserção que a sétima armadilha do plano exige, e que quase nunca se escreve:
com o circuito aberto, **o contador de tentativas do serviço de baixo não
sobe**. Um teste que só olhasse o erro passaria contra um breaker que chama e
descarta a resposta.

**Um breaker por serviço:** com o Laboratório morto, o circuito dele abre e o
do Prontuário continua fechado.

---

## O que este passo não prova

- **Não prova resistência a ataque.** Não há teste de penetração, fuzzing de
  entrada nem análise estática de segurança. O que há são casos negativos
  nomeados e uma matriz enumerada.
- **Não prova que a trilha é completa.** Ela registra o que passa pelo gateway.
  Comunicação serviço-a-serviço dentro da rede não deixa linha — o mediador
  chamando a Farmácia por gRPC não é auditado, e isso está dito.
- **Não prova sigilo em repouso.** O Postgres não usa criptografia de disco, e
  o dado é sintético.
- **Não prova nada sobre tempo.** Nenhum milissegundo entra em afirmação deste
  documento.
