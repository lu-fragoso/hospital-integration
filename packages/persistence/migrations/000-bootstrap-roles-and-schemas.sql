-- apply-as: admin
--
-- O ÚNICO arquivo deste diretório aplicado por um superusuário, e a exceção é
-- estrutural: `CREATE ROLE` exige superusuário ou `CREATEROLE`, e um banco não
-- consegue criar o primeiro dono de si mesmo. Todas as outras migrations são
-- aplicadas pelo role dono do schema que elas tocam, e o runner assere
-- `current_user` antes de executar cada uma (ver `src/runner.ts`).
--
-- O QUE ESTE ARQUIVO IMPÕE, e é a §7.4 deixando de ser convenção:
--
--   * um schema por serviço, com dono próprio;
--   * NENHUMA concessão cruzada. `ehr_app` não recebe `USAGE` em `pharmacy`, e
--     é a AUSÊNCIA de um `GRANT` que produz a negação — não há nada para
--     "desligar". Os `REVOKE ... FROM PUBLIC` abaixo existem porque `PUBLIC` é
--     o caminho pelo qual uma concessão aparece sem ninguém ter escrito uma;
--   * `audit` tem dono SEPARADO (`audit_owner`). Se um role de aplicação fosse
--     dono do schema de auditoria, o `REVOKE UPDATE, DELETE` da migration 003
--     seria teatro: dono pode se reconceder o que quiser, a qualquer momento,
--     sem passar por migration. Append-only imposto pelo banco exige que quem
--     escreve NÃO seja quem manda.
--
-- SENHAS. São fixture de ambiente de demonstração, injetadas pelo runner a
-- partir de variáveis de ambiente (`${POSTGRES_..._PASSWORD}`) e nunca
-- versionadas. O checksum gravado no ledger é calculado sobre o arquivo CRU,
-- antes da substituição, para que nenhum segredo entre no ledger. Não há vault
-- neste projeto e isso está declarado no README.

-- Roles de aplicação: um por serviço. `NOCREATEDB NOCREATEROLE NOSUPERUSER` é
-- explícito porque o default do Postgres já é esse e um default não é um
-- contrato — quem lê esta linha sabe que a ausência de poder é deliberada.
CREATE ROLE ehr_app LOGIN PASSWORD '${POSTGRES_EHR_APP_PASSWORD}'
  NOCREATEDB NOCREATEROLE NOSUPERUSER;
CREATE ROLE pharmacy_app LOGIN PASSWORD '${POSTGRES_PHARMACY_APP_PASSWORD}'
  NOCREATEDB NOCREATEROLE NOSUPERUSER;
CREATE ROLE laboratory_app LOGIN PASSWORD '${POSTGRES_LABORATORY_APP_PASSWORD}'
  NOCREATEDB NOCREATEROLE NOSUPERUSER;
CREATE ROLE readmodel_app LOGIN PASSWORD '${POSTGRES_READMODEL_APP_PASSWORD}'
  NOCREATEDB NOCREATEROLE NOSUPERUSER;

-- Não é um serviço: é o dono do schema de auditoria, e existe só para que os
-- quatro acima não sejam donos dele. Ver o comentário no topo.
CREATE ROLE audit_owner LOGIN PASSWORD '${POSTGRES_AUDIT_OWNER_PASSWORD}'
  NOCREATEDB NOCREATEROLE NOSUPERUSER;

-- Um schema por serviço, cada um com o seu dono. `readmodel` nasce aqui vazio:
-- o schema é da Fase 4, mas o ROLE e a fronteira são desta, porque criar a
-- fronteira depois significaria mexer em permissão com dado dentro.
CREATE SCHEMA ehr AUTHORIZATION ehr_app;
CREATE SCHEMA pharmacy AUTHORIZATION pharmacy_app;
CREATE SCHEMA laboratory AUTHORIZATION laboratory_app;
CREATE SCHEMA readmodel AUTHORIZATION readmodel_app;
CREATE SCHEMA audit AUTHORIZATION audit_owner;

-- `PUBLIC` é o role implícito de todo mundo. Sem estes `REVOKE`, uma concessão
-- futura a `PUBLIC` — feita por engano, ou por uma ferramenta — atravessaria
-- todas as fronteiras de uma vez e o teste do `JOIN` negado passaria a falhar
-- sem que nenhuma linha deste arquivo tivesse mudado.
REVOKE ALL ON SCHEMA ehr FROM PUBLIC;
REVOKE ALL ON SCHEMA pharmacy FROM PUBLIC;
REVOKE ALL ON SCHEMA laboratory FROM PUBLIC;
REVOKE ALL ON SCHEMA readmodel FROM PUBLIC;
REVOKE ALL ON SCHEMA audit FROM PUBLIC;

-- Todo role precisa de `USAGE` em `audit` para poder inserir na trilha. É a
-- ÚNICA travessia de fronteira concedida neste repositório, e ela é de uma via:
-- `USAGE` no schema não dá acesso a tabela nenhuma — as tabelas são concedidas
-- uma a uma na migration 003.
GRANT USAGE ON SCHEMA audit TO ehr_app, pharmacy_app, laboratory_app, readmodel_app;

-- `search_path` por role. Sem isto, cada serviço precisaria qualificar todo
-- nome de tabela, e a primeira consulta esquecida cairia em `public`.
ALTER ROLE ehr_app SET search_path = ehr, public;
ALTER ROLE pharmacy_app SET search_path = pharmacy, public;
ALTER ROLE laboratory_app SET search_path = laboratory, public;
ALTER ROLE readmodel_app SET search_path = readmodel, public;
ALTER ROLE audit_owner SET search_path = audit, public;
