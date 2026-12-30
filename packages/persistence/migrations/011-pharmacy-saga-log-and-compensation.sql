-- apply-as: pharmacy_app
--
-- DUAS COISAS, e as duas são da compensação.
--
-- 1. O LOG DE SAGA DA FARMÁCIA — o fragmento que ela escreve quando a saga é
--    coreografada. O DDL é o mesmo da migration 010 e os comentários que
--    explicam cada coluna estão lá, não repetidos aqui: dois textos sobre a
--    mesma decisão é como eles passam a discordar.
--
-- 2. OS ESTADOS QUE A COMPENSAÇÃO PRECISA EXISTIR PARA PODER REGISTRAR. A
--    migration 007 criou `reservations.status IN ('held','consumed')` e uma
--    `dispensations` sem estado nenhum, porque naquela fase nada desfazia
--    nada. As duas compensações da Farmácia precisam de um lugar onde o
--    desfeito FIQUE ESCRITO:
--
--      C2 ReleaseReservation  → a reserva vai de `held` para `released`
--      C3 CancelDispensation  → a dispensação vai de `confirmed` para
--                               `cancelled`, e a reserva VOLTA para `held`
--
--    Sem o estado `released`, uma reserva compensada seria indistinguível de
--    uma reserva nunca consumida, e o teste de compensação teria de asserir
--    sobre o estoque e torcer. Com ele, "a reserva foi liberada" é um valor
--    literal no banco.
--
-- POR QUE C3 DEVOLVE A RESERVA A `held` EM VEZ DE IR DIRETO A `released`. São
-- duas compensações diferentes, de dois passos diferentes, e a saga executa as
-- duas em ordem. Colapsá-las faria `CancelDispensation` fazer o trabalho de
-- `ReleaseReservation`, e a cadeia de compensação deixaria de ser observável
-- passo a passo — que é precisamente o que esta fase existe para mostrar.

CREATE TABLE pharmacy.saga_log (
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

CREATE INDEX saga_log_by_saga ON pharmacy.saga_log (saga_id, sequence);

-- ───────────────────────────────────────────────────────────────────────────
-- O estado que a compensação escreve.

ALTER TABLE pharmacy.reservations DROP CONSTRAINT reservations_status_check;
ALTER TABLE pharmacy.reservations
  ADD CONSTRAINT reservations_status_check
  CHECK (status IN ('held', 'consumed', 'released'));

-- `DEFAULT 'confirmed'` existe apenas para preencher as linhas já gravadas na
-- mesma instrução que acrescenta a coluna; toda escrita nova informa o valor.
-- Um default que a aplicação passasse a usar seria um estado decidido pelo
-- banco, e o estado de uma dispensação é decisão de quem a confirma.
ALTER TABLE pharmacy.dispensations
  ADD COLUMN status text NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('confirmed', 'cancelled'));

ALTER TABLE pharmacy.dispensations ALTER COLUMN status DROP DEFAULT;
