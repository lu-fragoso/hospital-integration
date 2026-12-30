-- apply-as: audit_owner
--
-- A TRILHA DE LEITURA GANHA AS TRÊS COLUNAS QUE FALTAVAM, e o gateway ganha
-- permissão de escrever nela.
--
-- `audit.access_log` nasceu na migration 003 e ficou VAZIA desde então, por
-- uma razão que a Fase 0 já tinha escrito: quem escreveria nela é o gateway, e
-- o gateway não existia. Agora existe, e três colunas que a §7.5 exige não
-- estavam lá:
--
--   `resource_id` — a INSTÂNCIA. Sem ela, "quem acessou qual prontuário"
--                   responde só a primeira metade da pergunta: dá para saber
--                   que alguém leu "um prontuário", não qual.
--   `transport`   — por qual dos quatro transportes o acesso veio. É o que
--                   torna a matriz de conformidade auditável DEPOIS do fato:
--                   a mesma leitura por REST e por GraphQL deixa duas linhas
--                   distinguíveis, e uma divergência entre eles aparece na
--                   trilha e não só no teste.
--   `policy`      — qual regra decidiu. Uma trilha que diz "negado" sem dizer
--                   por qual política é uma trilha que não se consegue auditar
--                   sem reconstruir o código daquele dia.
--
-- ───────────────────────────────────────────────────────────────────────────
-- POR QUE `ADD COLUMN ... NOT NULL DEFAULT` E DEPOIS `DROP DEFAULT`.
--
-- `ADD COLUMN x text NOT NULL` sem default FALHA numa tabela que já tem linha.
-- A tabela tem: `role-isolation.spec.ts` insere nela para provar que o
-- `REVOKE UPDATE, DELETE` do banco funciona, e essas linhas ficam. O default
-- preenche o passado; o `DROP DEFAULT` logo abaixo impede que o futuro seja
-- preenchido por omissão — um `INSERT` que esqueça `transport` passa a falhar,
-- em vez de gravar silenciosamente "rest" para um acesso que veio por gRPC.
--
-- Duas instruções separadas, e a ordem é o arquivo: invertê-las deixaria a
-- coluna sem default antes de haver valor para o passado, que é o erro que a
-- primeira linha deste comentário descreve.

ALTER TABLE audit.access_log
  ADD COLUMN resource_id text NOT NULL DEFAULT '',
  ADD COLUMN transport   text NOT NULL DEFAULT 'rest',
  ADD COLUMN policy      text NOT NULL DEFAULT '';

ALTER TABLE audit.access_log
  ALTER COLUMN resource_id DROP DEFAULT,
  ALTER COLUMN transport   DROP DEFAULT,
  ALTER COLUMN policy      DROP DEFAULT;

-- O `CHECK` é o mesmo conjunto de `TRANSPORTS` em `@hospital/security`, e
-- `gateway.spec.ts` confere que as duas listas são a mesma. Três declarações
-- do mesmo conjunto (o TypeScript, este `CHECK` e a matriz de conformidade)
-- são três chances de divergir; conferi-las é o que mantém a divergência
-- impossível em vez de improvável.
ALTER TABLE audit.access_log
  ADD CONSTRAINT access_log_transport_check
  CHECK (transport IN ('rest', 'grpc', 'graphql', 'websocket'));

-- ───────────────────────────────────────────────────────────────────────────
-- O GATEWAY PODE INSERIR E LER. NÃO PODE ALTERAR NEM APAGAR.
--
-- A ordem de 003 vale aqui inteira e pela mesma razão: `REVOKE` antes de
-- `GRANT` roda contra um role que não tinha privilégio nenhum, e o `GRANT`
-- seguinte repõe tudo. Primeiro o `GRANT`, depois o `REVOKE`.
--
-- `gateway_app` não estava na lista de `ALTER DEFAULT PRIVILEGES` da migration
-- 003 — ele não existia —, então as concessões nas DUAS tabelas de `audit`
-- são explícitas aqui, e a última instrução o acrescenta à regra padrão para
-- as tabelas que `audit_owner` criar daqui para a frente.
GRANT USAGE ON SCHEMA audit TO gateway_app;
GRANT SELECT, INSERT ON audit.access_log, audit.decision_log TO gateway_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA audit TO gateway_app;

REVOKE UPDATE, DELETE ON audit.access_log, audit.decision_log FROM gateway_app;

ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner IN SCHEMA audit
  GRANT SELECT, INSERT ON TABLES TO gateway_app;
ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner IN SCHEMA audit
  GRANT USAGE, SELECT ON SEQUENCES TO gateway_app;
