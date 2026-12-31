-- apply-as: laboratory_app
--
-- O MESMO OUTBOX E O MESMO INBOX DAS MIGRATIONS 006 E 008, no schema do
-- Laboratório — e a chegada dele desfaz uma decisão que a Fase 3 declarou.
--
-- O QUE A FASE 3 DIZIA, e por que estava certo então: "este serviço não tem
-- outbox, nem inbox, nem fila, e a ausência é decisão. O único fato que ele
-- publica vai para um CLIENTE por WebSocket, e declarar um outbox aqui seria
-- infraestrutura sem consumidor."
--
-- O QUE MUDOU: nasceu o consumidor. O modelo de leitura da Fase 4 responde o
-- histórico completo do paciente por UMA leitura, e o histórico inclui os
-- exames. A projeção consome do BROKER — ela conecta como `readmodel_app`, que
-- não tem `USAGE` em `laboratory` e nunca terá —, então os exames precisam
-- atravessar o exchange. Sem este arquivo, o modelo de leitura responderia
-- metade da pergunta e o `sameDataGuard` do benchmark recusaria publicar.
--
-- O INBOX NASCE JUNTO E ESTÁ VAZIO, de propósito. O Laboratório publica e não
-- consome: ele não participa da saga, e não há fila dele. A tabela existe
-- porque `packages/messaging` escreve nas duas com o MESMO SQL não
-- qualificado, e um schema que tivesse só metade do par faria o pacote
-- funcionar em dois serviços e quebrar no terceiro — exatamente a divergência
-- que `packages/persistence/src/database.spec.ts` compara contra o catálogo do
-- Postgres, coluna a coluna.
--
-- Os comentários que explicam CADA decisão (por que `published_at IS NULL` em
-- vez de apagar a linha, por que a chave do inbox é composta, por que o índice
-- é parcial) estão em `006-ehr-messaging.sql` e não são repetidos aqui.

CREATE TABLE laboratory.outbox (
  event_id        text PRIMARY KEY,
  event_type      text NOT NULL,
  correlation_id  text NOT NULL,
  occurred_at     timestamptz NOT NULL,
  payload_version integer NOT NULL CHECK (payload_version >= 1),
  payload         jsonb NOT NULL,
  sequence        bigint GENERATED ALWAYS AS IDENTITY,
  published_at    timestamptz
);

CREATE INDEX outbox_pending ON laboratory.outbox (sequence) WHERE published_at IS NULL;

CREATE SEQUENCE laboratory.event_number;

CREATE TABLE laboratory.inbox (
  consumer    text NOT NULL,
  message_id  text NOT NULL,
  received_at timestamptz NOT NULL,
  PRIMARY KEY (consumer, message_id)
);
