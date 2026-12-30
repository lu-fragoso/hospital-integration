-- apply-as: admin
--
-- O ROLE DO GATEWAY — e ele é o único role de aplicação SEM SCHEMA PRÓPRIO.
--
-- A ausência é a decisão inteira. O gateway não tem dado: ele tem decisão. O
-- que ele faz no banco é escrever a trilha de auditoria de leitura, que é a
-- resposta da §7.5 à pergunta "quem acessou qual prontuário e quando". Criar
-- um schema `gateway` daria a ele um lugar para guardar estado que ele não
-- deve ter.
--
-- E O QUE ELE **NÃO** PODE É A PARTE QUE IMPORTA. `gateway_app` não recebe
-- `USAGE` em `ehr`, `pharmacy`, `laboratory` nem `readmodel`. A consequência é
-- concreta e está declarada em `apps/gateway/src/ownership.ts`: para decidir
-- "este médico pode ler ESTE exame?" o gateway precisa saber de quem é o
-- exame, e ele NÃO PODE PERGUNTAR AO BANCO — ele pergunta ao serviço dono, por
-- uma rota interna, pagando uma chamada a mais. Esse é o preço que a §7.4
-- cobra da camada de autorização, e `role-isolation.spec.ts` assere as três
-- negações com `42501`.
--
-- A tentação óbvia — um `GRANT SELECT` em `laboratory.exams` "só para
-- autorizar" — faria do gateway o quinto componente a atravessar a fronteira
-- que `yarn evidence:denied-join` existe para demonstrar. O gatilho declarado
-- para a posse deixar de custar uma chamada é outro: o schema `readmodel` da
-- Fase 4, que não é de serviço nenhum.
--
-- A SENHA vem do ambiente, como as outras cinco. O checksum do ledger é
-- calculado sobre o arquivo CRU, antes da substituição.

CREATE ROLE gateway_app LOGIN PASSWORD '${POSTGRES_GATEWAY_APP_PASSWORD}'
  NOCREATEDB NOCREATEROLE NOSUPERUSER;

-- `search_path = audit` e não `gateway`: o schema que ele usa é o da trilha, e
-- é por isso que o `INSERT` de `@hospital/security` não qualifica o nome da
-- tabela — o mesmo mecanismo pelo qual `packages/messaging` escreve no outbox
-- dos dois serviços sem saber em qual schema está.
ALTER ROLE gateway_app SET search_path = audit, public;
