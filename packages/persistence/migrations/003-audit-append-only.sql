-- apply-as: audit_owner
--
-- A trilha de auditoria, append-only IMPOSTA PELO BANCO.
--
-- A ORDEM DESTE ARQUIVO É O ARQUIVO. Foi o detalhe que custou uma rodada no
-- spike de 25/12 e por isso está escrito por extenso: `REVOKE UPDATE, DELETE`
-- só significa alguma coisa DEPOIS do `GRANT`. Invertido, o `REVOKE` roda
-- contra uma tabela em que ninguém tinha privilégio nenhum, o `GRANT` seguinte
-- repõe tudo, e a trilha fica mutável sem nenhum erro aparecer — tudo continua
-- "funcionando". É a forma mais limpa de um guarda virar decoração.
--
-- A SEGUNDA METADE DO ARQUIVO RESOLVE UM PROBLEMA DIFERENTE, e é a escolha que
-- o plano mandou fazer com teste: `GRANT ... ON ALL TABLES IN SCHEMA` alcança
-- somente as tabelas que JÁ EXISTEM. Uma tabela criada por migration posterior
-- nasce sem concessão nenhuma, e o modo de falha é um serviço que para de
-- enxergar a própria trilha em produção, meses depois, sem nada ter mudado no
-- código dele.
--
--   Opção A — cada migration futura concede explicitamente.
--   Opção B — `ALTER DEFAULT PRIVILEGES`, uma vez, aqui.
--
-- ESCOLHIDA A B, e o critério é o modo de falha: na opção A o esquecimento é
-- SILENCIOSO até a primeira escrita em produção; na B não há o que esquecer. O
-- custo da B é ser invisível — quem lê a migration 004 não vê concessão
-- nenhuma e precisa saber que ela vem daqui. É por isso que
-- `004-audit-decision-log.sql` existe e é por isso que
-- `role-isolation.spec.ts` testa as DUAS tabelas: a concedida à mão e a
-- concedida por default privileges. Uma escolha sem teste seria uma opinião.

CREATE TABLE audit.access_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subject      text NOT NULL,
  resource     text NOT NULL,
  action       text NOT NULL,
  decision     text NOT NULL CHECK (decision IN ('allow', 'deny')),
  -- `DEFAULT now()` aqui é a EXCEÇÃO DECLARADA do determinismo. A trilha usa o
  -- relógio real porque uma auditoria com relógio de teste não é auditoria; em
  -- troca, nenhum campo de auditoria entra em artefato versionado, e as
  -- asserções sobre ela são de estrutura e contagem, nunca de valor.
  occurred_at  timestamptz NOT NULL DEFAULT now()
);

-- PRIMEIRO o GRANT.
GRANT SELECT, INSERT ON audit.access_log TO ehr_app, pharmacy_app, laboratory_app, readmodel_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA audit
  TO ehr_app, pharmacy_app, laboratory_app, readmodel_app;

-- DEPOIS o REVOKE. Hoje ele é redundante com o `GRANT` acima, que não concede
-- `UPDATE` nem `DELETE` — e fica assim mesmo, de propósito: ele é o que
-- transforma um `GRANT ALL` escrito por engano numa migration futura em erro
-- de teste em vez de numa trilha reescrita. `FROM PUBLIC` é o caminho pelo
-- qual um privilégio aparece sem ninguém o ter concedido a um role nomeado.
REVOKE UPDATE, DELETE ON audit.access_log
  FROM ehr_app, pharmacy_app, laboratory_app, readmodel_app, PUBLIC;

-- A opção B, para toda tabela que `audit_owner` criar daqui para a frente.
-- `FOR ROLE audit_owner` é obrigatório e é onde esta linha falha em silêncio se
-- escrita errada: default privileges valem para objetos criados PELO ROLE
-- nomeado, e as migrations de `audit` são aplicadas por ele — o runner assere
-- `current_user` antes de executar, então os dois lados não podem divergir.
ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner IN SCHEMA audit
  GRANT SELECT, INSERT ON TABLES TO ehr_app, pharmacy_app, laboratory_app, readmodel_app;
ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner IN SCHEMA audit
  GRANT USAGE, SELECT ON SEQUENCES TO ehr_app, pharmacy_app, laboratory_app, readmodel_app;
