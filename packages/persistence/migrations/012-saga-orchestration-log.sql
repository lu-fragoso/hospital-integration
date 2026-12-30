-- apply-as: saga_app
--
-- O SCHEMA DO MEDIADOR: o log de saga da orquestração, a sequência que aloca
-- os identificadores dele, e um outbox.
--
-- O LOG tem o DDL das migrations 010 e 011, e os comentários que explicam cada
-- coluna estão na 010. O que muda é QUEM escreve: aqui é o mediador, e por
-- isso as sete entradas de uma saga falha ficam todas neste arquivo. Na
-- coreografia elas ficam partidas entre dois schemas que nenhum role alcança
-- ao mesmo tempo. A diferença é o que `benchmark/saga-debuggability/` conta.
--
-- A SEQUÊNCIA `saga_number` É A DO MEDIADOR, e os identificadores dela levam o
-- prefixo `SAGA-O-`. O Prontuário continua alocando `SAGA-` para as sagas
-- coreografadas. Dois alocadores com o mesmo prefixo produziriam `SAGA-00001`
-- duas vezes, e `ehr.prescriptions.saga_id` é UNIQUE — a colisão pararia no
-- banco, no meio de uma demonstração. O prefixo nomeia o alocador, exatamente
-- como `EVT-EHR-` e `EVT-PHA-` já fazem.
--
-- O OUTBOX EXISTE POR UM MOTIVO SÓ, e ele é o caso da compensação que falha.
-- Quando o mediador esgota as tentativas de uma compensação, ele precisa
-- gravar `compensation_failed` E mandar a mensagem para a dead-letter
-- exchange. As duas coisas num commit só é exatamente o que o outbox
-- transacional faz; publicar direto deixaria a janela em que o processo morre
-- entre a gravação e a publicação, e a entrada da DLQ simplesmente não
-- existiria. O relay é o mesmo de `packages/messaging`.
--
-- NÃO HÁ INBOX AQUI, e a ausência é a decisão: o mediador não consome evento
-- de ninguém. Ele COMANDA, por gRPC e por HTTP, e espera a resposta. Declarar
-- um inbox para ele seria declarar um assinante que não existe — e "quem
-- precisa conhecer quem" é precisamente o que esta fase mede.

CREATE TABLE saga.saga_log (
  saga_id     text NOT NULL,
  sequence    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  variant     text NOT NULL CHECK (variant IN ('orchestration', 'choreography')),
  step        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('forward', 'compensation')),
  attempt     integer NOT NULL CHECK (attempt >= 1),
  outcome     text NOT NULL CHECK (outcome IN (
                'started', 'completed', 'failed', 'compensation_failed', 'concluded')),
  detail      text,
  recorded_at timestamptz NOT NULL
);

CREATE INDEX saga_log_by_saga ON saga.saga_log (saga_id, sequence);

CREATE SEQUENCE saga.saga_number;
CREATE SEQUENCE saga.event_number;

-- O MESMO OUTBOX das migrations 006 e 008, coluna por coluna. Ver a 006 para o
-- porquê de cada decisão; `database.spec.ts` compara as três definições contra
-- o catálogo do Postgres.
CREATE TABLE saga.outbox (
  event_id        text PRIMARY KEY,
  event_type      text NOT NULL,
  correlation_id  text NOT NULL,
  occurred_at     timestamptz NOT NULL,
  payload_version integer NOT NULL CHECK (payload_version >= 1),
  payload         jsonb NOT NULL,
  sequence        bigint GENERATED ALWAYS AS IDENTITY,
  published_at    timestamptz
);

CREATE INDEX outbox_pending ON saga.outbox (sequence) WHERE published_at IS NULL;
