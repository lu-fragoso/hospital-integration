# Passo 2 — Condutores arquiteturais

**Situação: pronto.** Escrito na Fase 0, porque é entrada e não relato.

Quatro condutores, cada um com **cenário de qualidade** no formato da disciplina
(estímulo → ambiente → resposta → medida da resposta) e com a **resposta
arquitetural** que o repositório dá — incluindo a parte que ainda não foi dada.

A coluna que importa é a última: um condutor sem resposta verificável é um
adjetivo.

---

## CA-1 · Segurança

Dado sensível de saúde, com atores que veem recortes diferentes do mesmo
sistema.

**Cenário de qualidade.** Um médico autenticado solicita o prontuário de um
paciente que **não** está sob sua responsabilidade, pela API pública, em
operação normal. O sistema **nega** a leitura, registra a tentativa na trilha de
auditoria com sujeito, recurso e decisão, e a resposta não revela se o paciente
existe. **Medida:** a decisão é a mesma qualquer que seja o transporte usado
(REST, gRPC, GraphQL ou WebSocket), e a linha de auditoria existe para toda
tentativa, permitida ou negada.

**Resposta arquitetural.**

| Mecanismo | Estado |
|---|---|
| Gateway como entrada única; serviços sem porta publicada no perfil padrão | Fase 3 |
| Validação de token RS256 contra JWKS, com os casos negativos (`alg: none`, algoritmo trocado, `kid` desconhecido, `aud` errado, expirado) | Fase 3 |
| **Decisão de autorização em um pacote só**, consumido por todos os transportes, com teste de conformidade que falha se dois transportes divergirem | Fase 3 |
| Trilha de auditoria **append-only imposta pelo banco** | **Fase 0 — construído** |
| Separação de dados por role, sem concessão cruzada | **Fase 0 — construído** |

**O que já está construído, e por quê é este pedaço primeiro:** a parte da
segurança que é mais fácil de fingir é a que depende do banco. `REVOKE UPDATE,
DELETE` no role da aplicação, com o schema de auditoria pertencendo a um role
que a aplicação não tem, é a diferença entre "a aplicação não altera a trilha" e
"a aplicação **não consegue** alterar a trilha". O teste tenta o `UPDATE` e
assere a negação pelo código `42501`.

**O que este condutor NÃO entrega, dito aqui:** conformidade regulatória. A
trilha é **um** dos controles que a LGPD exige. Consentimento, direitos do
titular, retenção, anonimização e resposta a incidente estão fora.

---

## CA-2 · Interoperabilidade

Sistemas heterogêneos, com sistemas novos previstos — e com fluxos cujas
exigências se contradizem.

**Cenário de qualidade.** Um quarto sistema precisa consumir o evento "resultado
de exame pronto", em desenvolvimento, sem que nenhum dos três sistemas
existentes seja alterado. O novo consumidor liga-se ao broker e começa a
receber. **Medida:** número de arquivos alterados nos serviços existentes para
que o novo consumidor funcione — **zero**.

**Resposta arquitetural.** Contratos explícitos e versionados em
`packages/contracts` (`.proto` com numeração de campo pinada por teste, e
schemas de evento com envelope versionado); mensageria por **exchange `topic`
durável**, em que acrescentar um assinante é acrescentar um binding; e um estilo
de API por fluxo, escolhido pela exigência do fluxo e não por uniformidade.

A tabela de estilo por fluxo, com o número que sustenta cada escolha e a
ressalva colada, está no README e é conferida contra o artefato do repositório
irmão pelo CI.

---

## CA-3 · Confiabilidade

"Resultado de exame não pode se perder" é a frase do enunciado, e ela tem duas
metades que exigem mecanismos diferentes.

**Cenário de qualidade.** O Laboratório conclui um exame e publica o evento no
mesmo instante em que o serviço consumidor está fora do ar. Quando o consumidor
volta, ele processa o evento. **Medida:** o evento é processado exatamente uma
vez do ponto de vista do efeito — entrega duplicada pelo broker não produz efeito
duplicado.

**Resposta arquitetural.**

| Mecanismo | O que ele fecha | Estado |
|---|---|---|
| Fila durável, mensagem persistente, `ack` manual | O evento sobrevive ao consumidor cair | Fase 1 |
| **Outbox transacional** | A janela entre "o estado mudou" e "o evento foi publicado" | Fase 1 |
| **Inbox com deduplicação** | Entrega duplicada, que é o comportamento normal de confirmação em pelo menos uma vez | Fase 1 |
| Dead-letter exchange | O caso em que a própria compensação falha; a partir dali a resolução é **intervenção humana** | Fase 2 |
| Circuit breaker por contagem de falhas | Um serviço lento derrubando a cadeia | Fase 3 |

**O custo que este condutor paga para o CA-4, e que precisa estar escrito:** uma
instância de banco única é um **domínio de falha compartilhado**. O banco cair
derruba os três serviços. Esse é o preço da decisão de persistência, e ele
enfraquece justamente este condutor. O gatilho que justificaria pagar a
complexidade de três instâncias está no passo 6.

---

## CA-4 · Extensibilidade

Acrescentar um sistema não pode exigir reescrever os existentes.

**Cenário de qualidade.** Um quinto passo é inserido na saga de prescrição, em
desenvolvimento. **Medida:** quantos serviços precisam de alteração — contado
com `git diff --numstat` sobre uma branch descartável, nas duas variantes
(orquestração e coreografia), e publicado como número em
`benchmark/saga-debuggability/results.json`. **Ainda não medido**: o artefato
nasce na Fase 2.

**Resposta arquitetural.** Serviços autônomos com dado próprio; coreografia por
eventos, em que o publicador não conhece o assinante; contratos compartilhados
num monorepo, em que mudar o contrato e os consumidores é **um commit** — e o
`tsc --noEmit` único sobre todos os workspaces é o que faz o consumidor
esquecido quebrar o build.

**A tensão com o CA-1, declarada:** extensibilidade pede acoplamento baixo;
segurança pede decisão de autorização em um lugar só. As duas são conciliadas
pondo a **política** num pacote compartilhado e a **reação a evento** em cada
serviço. Um serviço novo escreve o seu handler; ele não escreve a sua própria
regra de autorização.

---

## O que estes quatro condutores deixam de fora, de propósito

Desempenho sob carga, elasticidade e custo operacional **não são condutores
deste projeto**. Nenhuma decisão aqui foi tomada por velocidade — e a medição de
latência do repositório irmão, feita depois do plano, **contradiz** uma
justificativa de velocidade para o gRPC. Pôr desempenho na lista obrigaria a
medir o que este repositório não mede, e condutor sem medida é adjetivo.
