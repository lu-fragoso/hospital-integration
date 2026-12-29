-- apply-as: ehr_app
--
-- OUTBOX E INBOX DO PRONTUÁRIO, no schema do próprio serviço.
--
-- POR QUE NO SCHEMA DO SERVIÇO, e não num schema `messaging` compartilhado:
-- o outbox transacional só é transacional se a linha do evento e a linha de
-- estado forem gravadas NA MESMA TRANSAÇÃO. Transação é por conexão, e cada
-- serviço conecta como o seu próprio role, que não alcança o schema do outro.
-- Um outbox compartilhado exigiria uma concessão cruzada — isto é, desfazer
-- exatamente a fronteira que o repositório existe para impor.
--
-- O MESMO DDL É APLICADO NO SCHEMA `pharmacy` POR `008-pharmacy-messaging.sql`.
-- A duplicação é deliberada e `packages/persistence/src/messaging-schema.spec.ts`
-- compara as duas definições coluna a coluna contra o catálogo do Postgres: se
-- elas divergirem, `packages/messaging` — que escreve nas duas com o MESMO SQL
-- não qualificado, resolvido por `search_path` — passaria a funcionar num lado
-- e a falhar no outro. Fatorar o DDL num arquivo só não é possível porque cada
-- migration é aplicada por UM role, e são dois donos diferentes.

-- ───────────────────────────────────────────────────────────────────────────
-- OUTBOX.
--
-- `event_id` é a CHAVE PRIMÁRIA e é também a chave de deduplicação do inbox do
-- outro lado. Ele vem de uma sequência, não de sorteio: um identificador
-- aleatório num artefato versionado faria o `results.json` do benchmark mudar
-- a cada execução.
--
-- `published_at IS NULL` é "pendente". A alternativa — apagar a linha depois
-- de publicar — perderia a única evidência de que o evento existiu, e é
-- justamente essa evidência que a Fase 2 lê para reconstruir uma saga falha.
--
-- `sequence` dá ORDEM DE GRAVAÇÃO dentro do serviço. Não é ordem de ENTREGA:
-- nenhum teste deste repositório assere ordem de chegada no broker, porque
-- ordem sob broker real não é determinística e não precisa ser.
CREATE TABLE ehr.outbox (
  event_id        text PRIMARY KEY,
  event_type      text NOT NULL,
  correlation_id  text NOT NULL,
  -- Fornecido pela aplicação, vindo do `Clock` injetado. Sem `DEFAULT now()`,
  -- como em toda tabela de domínio deste repositório.
  occurred_at     timestamptz NOT NULL,
  payload_version integer NOT NULL CHECK (payload_version >= 1),
  payload         jsonb NOT NULL,
  sequence        bigint GENERATED ALWAYS AS IDENTITY,
  published_at    timestamptz
);

-- Índice PARCIAL: o relay só procura pendente, e o pendente é a minoria depois
-- de alguns minutos de operação. Um índice sobre a tabela inteira cresceria
-- com o histórico sem servir à única consulta que o relay faz.
CREATE INDEX outbox_pending ON ehr.outbox (sequence) WHERE published_at IS NULL;

CREATE SEQUENCE ehr.event_number;

-- ───────────────────────────────────────────────────────────────────────────
-- INBOX.
--
-- A chave é (consumer, message_id) e NÃO message_id sozinho: dois consumidores
-- dentro do mesmo serviço precisam cada um ver a mensagem uma vez. Com a chave
-- só no id, o segundo consumidor a chegar acharia que já tinha processado.
--
-- `message_id` é texto e não tem formato imposto aqui de propósito: para
-- mensagem de broker ele é o `eventId` do envelope; para comando gRPC ele é
-- `<saga_id>:<step>`, que é o que o próprio `.proto` declara como chave de
-- idempotência. É o MESMO mecanismo nos dois casos, e é por isso que ele mora
-- numa tabela só.
CREATE TABLE ehr.inbox (
  consumer    text NOT NULL,
  message_id  text NOT NULL,
  received_at timestamptz NOT NULL,
  PRIMARY KEY (consumer, message_id)
);
