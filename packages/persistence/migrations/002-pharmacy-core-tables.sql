-- apply-as: pharmacy_app
--
-- O outro lado da fronteira, aplicado pelo seu próprio dono.
--
-- ESCOPO DELIBERADO: só `stock_items`, e só as colunas que a evidência da §7.3
-- precisa. Reserva e dispensação são da Fase 1 e da Fase 2.
--
-- O SEED NÃO INCLUI o medicamento de estoque deliberadamente insuficiente. Ele
-- é o insumo da compensação da Fase 2 e o plano diz, nominalmente, que ele
-- nasce na Fase 1 — pô-lo aqui faria parecer que existe uma saga para ele
-- exercitar. As quantidades abaixo são folgadas de propósito.

CREATE TABLE pharmacy.stock_items (
  medication_id  text PRIMARY KEY,
  label          text NOT NULL,
  quantity       integer NOT NULL CHECK (quantity >= 0),
  recorded_at    timestamptz NOT NULL
);

INSERT INTO pharmacy.stock_items (medication_id, label, quantity, recorded_at) VALUES
  ('MED-00001', 'Medicamento Sintetico A', 40, '2026-01-01T00:00:00.000Z'),
  ('MED-00002', 'Medicamento Sintetico B', 25, '2026-01-01T00:00:00.000Z');
