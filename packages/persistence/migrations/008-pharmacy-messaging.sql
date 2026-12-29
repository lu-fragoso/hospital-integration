-- apply-as: pharmacy_app
--
-- O MESMO OUTBOX E O MESMO INBOX DA MIGRATION 006, no schema da Farmácia.
--
-- A duplicação do DDL é consequência direta da fronteira: cada migration é
-- aplicada por UM role, e estes objetos têm outro dono. O que impede as duas
-- definições de derivarem é `packages/persistence/src/messaging-schema.spec.ts`,
-- que lê o catálogo do Postgres e compara as colunas das duas tabelas uma a
-- uma. `packages/messaging` escreve nos dois schemas com o MESMO SQL não
-- qualificado — resolvido por `search_path`, que a migration 000 fixou por
-- role —, então uma coluna a mais de um lado seria um pacote que funciona num
-- serviço e quebra no outro.
--
-- Os comentários que explicam CADA decisão (por que `published_at IS NULL` em
-- vez de apagar a linha, por que a chave do inbox é composta, por que o índice
-- é parcial) estão em `006-ehr-messaging.sql` e não são repetidos aqui: dois
-- textos sobre a mesma decisão é como eles passam a discordar.

CREATE TABLE pharmacy.outbox (
  event_id        text PRIMARY KEY,
  event_type      text NOT NULL,
  correlation_id  text NOT NULL,
  occurred_at     timestamptz NOT NULL,
  payload_version integer NOT NULL CHECK (payload_version >= 1),
  payload         jsonb NOT NULL,
  sequence        bigint GENERATED ALWAYS AS IDENTITY,
  published_at    timestamptz
);

CREATE INDEX outbox_pending ON pharmacy.outbox (sequence) WHERE published_at IS NULL;

CREATE SEQUENCE pharmacy.event_number;

CREATE TABLE pharmacy.inbox (
  consumer    text NOT NULL,
  message_id  text NOT NULL,
  received_at timestamptz NOT NULL,
  PRIMARY KEY (consumer, message_id)
);
