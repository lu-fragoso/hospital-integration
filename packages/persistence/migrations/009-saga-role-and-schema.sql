-- apply-as: admin
--
-- O SEGUNDO E ÚLTIMO ARQUIVO APLICADO POR SUPERUSUÁRIO, pela mesma razão
-- estrutural da migration 000: `CREATE ROLE` não é delegável, e um banco não
-- cria o primeiro dono de si mesmo. Tudo o que vier depois disto no schema
-- `saga` é aplicado por `saga_app`.
--
-- POR QUE EXISTE UM SCHEMA `saga`, E POR QUE ELE NÃO É O DE NENHUM SERVIÇO.
--
-- A Fase 2 tem um MEDIADOR com log de saga persistido. O log é dele: é o que
-- ele decidiu, em que ordem, com quantas tentativas e como terminou. Pô-lo no
-- schema do Prontuário faria o Prontuário ser o orquestrador por acidente de
-- localização — exatamente o que `packages/saga` existe para impedir — e
-- viciaria a comparação com a coreografia, que é o entregável desta fase.
--
-- A CONSEQUÊNCIA MEDÍVEL, e ela é o ponto: na ORQUESTRAÇÃO o log inteiro de uma
-- saga falha está num lugar só, alcançável por um role só. Na COREOGRAFIA ele
-- está partido entre `ehr.saga_log` e `pharmacy.saga_log`, e nenhum role
-- alcança os dois — reconstruir a saga custa duas conexões, com dois roles,
-- pelo mesmo motivo pelo qual o `JOIN` da §7.3 não roda. Essa diferença não foi
-- inventada para a medição; ela cai da arquitetura, e é o que
-- `benchmark/saga-debuggability/` vai contar.
--
-- NENHUMA CONCESSÃO CRUZADA, como sempre: `saga_app` não recebe `USAGE` em
-- `ehr` nem em `pharmacy`, e os dois não recebem `USAGE` em `saga`. O mediador
-- fala com os serviços por gRPC e por HTTP, nunca por banco.

CREATE ROLE saga_app LOGIN PASSWORD '${POSTGRES_SAGA_APP_PASSWORD}'
  NOCREATEDB NOCREATEROLE NOSUPERUSER;

CREATE SCHEMA saga AUTHORIZATION saga_app;

REVOKE ALL ON SCHEMA saga FROM PUBLIC;

-- `USAGE` em `audit` é a única travessia concedida neste repositório, e ela é
-- de uma via: não dá acesso a tabela nenhuma. A migration 003 concede as
-- tabelas uma a uma, e o orquestrador ainda não escreve na trilha — a
-- auditoria de leitura é do gateway, na Fase 3.
GRANT USAGE ON SCHEMA audit TO saga_app;

ALTER ROLE saga_app SET search_path = saga, public;
