-- apply-as: ehr_app
--
-- Aplicada pelo DONO do schema, não por superusuário. É o que faz a fronteira
-- valer também para o processo de migração: se o `ehr_app` não consegue criar
-- a tabela, a separação está errada e isso aparece aqui, não em produção.
--
-- ESCOPO DELIBERADO. Duas tabelas, com as colunas que a evidência da §7.3
-- precisa e nada além. A Fase 1 é quem desenha o esquema de prescrição de
-- verdade (itens, posologia, estado da saga); antecipar colunas aqui seria
-- desenhar para um serviço que ainda não existe.
--
-- NENHUM `DEFAULT now()`. O instante vem do `Clock` injetado na aplicação. Com
-- o relógio dentro do banco, nenhum teste de saga consegue pinar uma ordem e
-- nenhum `results.json` que leia daqui é estável entre duas execuções — e o
-- determinismo é o que o CI guarda com `git diff --exit-code`. A exceção
-- declarada é o schema `audit`, e só ele.

CREATE TABLE ehr.patients (
  id            text PRIMARY KEY,
  full_name     text NOT NULL,
  -- `recorded_at` é fornecido pela aplicação. Ver o comentário acima.
  recorded_at   timestamptz NOT NULL
);

CREATE TABLE ehr.prescriptions (
  id              text PRIMARY KEY,
  patient_id      text NOT NULL REFERENCES ehr.patients (id),
  prescriber_crm  text NOT NULL,
  -- `medication_id` aponta para `pharmacy.stock_items.medication_id` e NÃO tem
  -- chave estrangeira — não pode ter: a tabela referida está noutro schema, sob
  -- outro role, e `ehr_app` não enxerga nem o schema. Esta linha é a forma
  -- exata do custo que a §7.3 pede para demonstrar antes de propor solução:
  -- a integridade referencial entre serviços deixa de ser do banco.
  medication_id   text NOT NULL,
  quantity        integer NOT NULL CHECK (quantity > 0),
  status          text NOT NULL CHECK (status IN ('pending', 'fulfilled', 'unfulfilled')),
  recorded_at     timestamptz NOT NULL
);

-- SEED MÍNIMO E DETERMINÍSTICO. Existe por um motivo só: fazer o `JOIN`
-- negado ser negado por PERMISSÃO e não por ausência de dado. Um teste que
-- passasse porque a tabela está vazia seria exatamente o modo de falha que
-- este projeto já encontrou quatro vezes no repositório irmão.
--
-- Os instantes são literais fixos, não `now()`. Os nomes são sintéticos e não
-- coincidem com pessoa real (aviso no topo do README).
INSERT INTO ehr.patients (id, full_name, recorded_at) VALUES
  ('PAT-0001', 'Paciente Sintetico Um',   '2026-01-01T00:00:00.000Z'),
  ('PAT-0002', 'Paciente Sintetico Dois', '2026-01-01T00:00:00.000Z');

INSERT INTO ehr.prescriptions
  (id, patient_id, prescriber_crm, medication_id, quantity, status, recorded_at) VALUES
  ('PRE-00001', 'PAT-0001', 'CRM/MG 100001', 'MED-00001', 2, 'pending', '2026-01-02T00:00:00.000Z'),
  ('PRE-00002', 'PAT-0002', 'CRM/MG 100002', 'MED-00002', 1, 'pending', '2026-01-02T00:00:00.000Z');
