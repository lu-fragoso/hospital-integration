-- apply-as: pharmacy_app
--
-- RESERVA E DISPENSAÇÃO — o outro lado do caminho feliz da Fase 1, aplicado
-- pelo dono do schema, como toda migration deste diretório fora da 000.
--
-- A DISTINÇÃO QUE ESTE ARQUIVO EXISTE PARA GRAVAR: `quantity` é o que está na
-- prateleira; `reserved` é o que já está prometido a alguém e ainda não saiu.
-- Disponível é a diferença. Sem as duas colunas, reservar teria de baixar o
-- estoque — e aí a reserva e a dispensação seriam a mesma operação, o passo S2
-- e o passo S3 da saga colapsariam num só, e a compensação da Fase 2
-- (`ReleaseReservation`) não teria o que desfazer.
--
-- `CHECK (reserved <= quantity)` é o que torna "não se reserva o que não
-- existe" uma restrição do BANCO em vez de uma regra da aplicação. A Fase 2
-- tem um teste de concorrência pela última unidade; ele precisa de um lugar
-- onde a corrida PARE, e este é o lugar.

ALTER TABLE pharmacy.stock_items
  ADD COLUMN reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0);

ALTER TABLE pharmacy.stock_items
  ADD CONSTRAINT stock_items_reserved_within_quantity CHECK (reserved <= quantity);

-- ───────────────────────────────────────────────────────────────────────────
-- Identidade determinística, como no schema `ehr`: sequência por agregado.

CREATE SEQUENCE pharmacy.reservation_number;
CREATE SEQUENCE pharmacy.dispensation_number;

CREATE TABLE pharmacy.reservations (
  id              text PRIMARY KEY,
  -- `saga_id` é único: é a chave de correlação que chega no comando gRPC, e
  -- duas reservas para a mesma correlação seriam estoque prometido duas vezes
  -- para o mesmo pedido. A idempotência do comando é verificada pelo inbox
  -- ANTES de chegar aqui; esta restrição é a rede embaixo dela, para o caso de
  -- a verificação ser contornada por um caminho novo.
  saga_id         text NOT NULL UNIQUE,
  prescription_id text NOT NULL,
  status          text NOT NULL CHECK (status IN ('held', 'consumed')),
  recorded_at     timestamptz NOT NULL
);

CREATE TABLE pharmacy.reservation_items (
  reservation_id text    NOT NULL REFERENCES pharmacy.reservations (id),
  medication_id  text    NOT NULL REFERENCES pharmacy.stock_items (medication_id),
  quantity       integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (reservation_id, medication_id)
);

CREATE TABLE pharmacy.dispensations (
  id              text PRIMARY KEY,
  saga_id         text NOT NULL UNIQUE,
  -- Uma reserva produz no máximo uma dispensação. `UNIQUE` aqui é o que
  -- impede a mesma reserva de ser consumida duas vezes por dois caminhos.
  reservation_id  text NOT NULL UNIQUE REFERENCES pharmacy.reservations (id),
  prescription_id text NOT NULL,
  recorded_at     timestamptz NOT NULL
);

-- ───────────────────────────────────────────────────────────────────────────
-- O MEDICAMENTO DE ESTOQUE DELIBERADAMENTE INSUFICIENTE.
--
-- A migration 002 disse, por extenso, que ele NÃO entrava na Fase 0 porque
-- "pô-lo aqui faria parecer que existe uma saga para ele exercitar". Ele nasce
-- agora, nesta fase, exatamente como o plano manda — e continua sem saga que o
-- exercite: NESTA FASE ELE NÃO É USADO POR NADA. É insumo da compensação da
-- Fase 2, e o que o torna insumo é a desigualdade entre o que há na prateleira
-- e o que o cenário de compensação vai pedir.
--
-- A desigualdade é verificada por teste, contra os dois literais exportados em
-- `packages/persistence/src/seed.ts` — sem o teste, "insuficiente" seria uma
-- palavra num comentário, e um `UPDATE` futuro poderia torná-lo suficiente sem
-- nada ficar vermelho.
INSERT INTO pharmacy.stock_items (medication_id, label, quantity, reserved, recorded_at) VALUES
  ('MED-00003', 'Medicamento Sintetico C', 1, 0, '2026-01-01T00:00:00.000Z'),
  -- Estoque folgado, como os dois da Fase 0. Existe porque MED-00004 é a
  -- fixture de ALERGIA do schema `ehr`, e uma recusa por alergia que também
  -- pudesse ser recusa por estoque não provaria qual das duas disparou.
  ('MED-00004', 'Medicamento Sintetico D', 30, 0, '2026-01-01T00:00:00.000Z');
