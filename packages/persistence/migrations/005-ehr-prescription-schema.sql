-- apply-as: ehr_app
--
-- O ESQUEMA DE PRESCRIÇÃO DE VERDADE. A migration 001 criou duas tabelas com
-- "as colunas que a evidência da §7.3 precisa e nada além", e disse por
-- extenso que a Fase 1 desenharia o esquema real. É esta migration.
--
-- O QUE MUDA, E POR QUÊ:
--
--   * `ehr.prescriptions.medication_id` e `.quantity` SAEM. Uma prescrição tem
--     N linhas, não uma; as duas colunas existiam para o `JOIN` negado ter o
--     que atravessar. O conteúdo delas é migrado para `ehr.prescription_items`
--     antes de serem derrubadas, e o `JOIN` negado passa a atravessar a tabela
--     de itens — `scripts/denied-join.ts` foi atualizado no mesmo commit.
--   * entram `practitioners`, `medications`, `drug_interactions`,
--     `health_plan_coverage` e `patient_allergies`: são os fatos que o
--     `PrescribingContext` do agregado portado EXIGE para avaliar R1, R2, R3,
--     R4, R5, R8 e R9. Sem eles o serviço teria de inventar o contexto, e um
--     agregado alimentado por contexto inventado não avalia invariante nenhuma.
--
-- A CÓPIA POR VALOR EM `prescription_items` É DELIBERADA. Os limites clínicos
-- (`max_daily_dose`, `max_duration_days`, `active_ingredient`, `controlled`)
-- são gravados NA LINHA, e não lidos de `ehr.medications` na leitura. É o que
-- `PrescribedMedication` é no domínio: a cópia feita na emissão. Sem ela, um
-- medicamento que mude de limite amanhã faria uma receita emitida ontem ser
-- recusada ao ser LIDA — o passado seria reescrito pela leitura.
--
-- NENHUM `DEFAULT now()`, como na 001. O instante vem do `Clock` injetado.
-- `issued_on` é DATE e vem do pedido, porque é fato clínico e não carimbo.

-- ───────────────────────────────────────────────────────────────────────────
-- Fatos de referência que o contexto de prescrição consome.

CREATE TABLE ehr.practitioners (
  id                 text PRIMARY KEY,
  full_name          text NOT NULL,
  -- O CRM é único: dois prescritores com o mesmo CRM é dado corrompido, e o
  -- banco é o lugar onde isso para.
  crm                text NOT NULL UNIQUE,
  controlled_license boolean NOT NULL,
  recorded_at        timestamptz NOT NULL
);

CREATE TABLE ehr.medications (
  id                text PRIMARY KEY,
  name              text NOT NULL,
  active_ingredient text NOT NULL,
  controlled        boolean NOT NULL,
  max_daily_dose    numeric NOT NULL CHECK (max_daily_dose > 0),
  max_duration_days integer NOT NULL CHECK (max_duration_days >= 1),
  dose_unit         text NOT NULL,
  recorded_at       timestamptz NOT NULL
);

-- O catálogo de interações. `one_ingredient < other_ingredient` não é capricho
-- de ordenação: é o que impede o par (A,B) e o par (B,A) de coexistirem como
-- duas linhas com severidades diferentes. O agregado ordena antes de
-- consultar, e o banco impõe que só exista uma ordem gravada.
CREATE TABLE ehr.drug_interactions (
  one_ingredient   text NOT NULL,
  other_ingredient text NOT NULL,
  severity         text NOT NULL CHECK (severity IN ('mild', 'moderate', 'severe')),
  PRIMARY KEY (one_ingredient, other_ingredient),
  CHECK (one_ingredient < other_ingredient)
);

CREATE TABLE ehr.health_plan_coverage (
  health_plan_id    text NOT NULL,
  active_ingredient text NOT NULL,
  PRIMARY KEY (health_plan_id, active_ingredient)
);

ALTER TABLE ehr.patients ADD COLUMN health_plan_id text;

CREATE TABLE ehr.patient_allergies (
  patient_id        text NOT NULL REFERENCES ehr.patients (id),
  active_ingredient text NOT NULL,
  PRIMARY KEY (patient_id, active_ingredient)
);

-- ───────────────────────────────────────────────────────────────────────────
-- IDENTIDADE DETERMINÍSTICA. Sequência por agregado, nunca UUID aleatório: um
-- `results.json` versionado que contivesse um identificador sorteado nunca
-- regeneraria idêntico, e o guarda de `git diff` do CI ficaria vermelho a cada
-- execução sem que nada tivesse mudado.
--
-- `saga_id` tem o nome que o CONTRATO já usa (`ReserveStockRequest.saga_id`,
-- commitado na Fase 0). NESTA FASE NÃO HÁ SAGA: nada compensa, não há log de
-- saga e não há injeção de falha — o campo correlaciona o caminho para a
-- frente e nada mais. A Fase 2 é quem o faz valer o nome. Está dito no README.
CREATE SEQUENCE ehr.patient_number;
CREATE SEQUENCE ehr.prescription_number;
CREATE SEQUENCE ehr.saga_number;

ALTER TABLE ehr.prescriptions
  ADD COLUMN prescribed_by   text REFERENCES ehr.practitioners (id),
  ADD COLUMN issued_on       date,
  ADD COLUMN renewed_from    text REFERENCES ehr.prescriptions (id),
  ADD COLUMN saga_id         text,
  -- Preenchido quando a dispensação volta da Farmácia. Sem chave estrangeira:
  -- a tabela referida é de OUTRO serviço, sob outro role, noutro schema que
  -- `ehr_app` não enxerga. É a mesma forma de custo que a 001 já registrava
  -- para `medication_id`, e agora ela aparece no estado do fluxo.
  ADD COLUMN dispensation_id text;

CREATE TABLE ehr.prescription_items (
  prescription_id             text    NOT NULL REFERENCES ehr.prescriptions (id),
  line_number                 integer NOT NULL CHECK (line_number >= 1),
  medication_id               text    NOT NULL,
  -- A cópia por valor. Ver o comentário do topo.
  active_ingredient           text    NOT NULL,
  controlled                  boolean NOT NULL,
  max_daily_dose              numeric NOT NULL CHECK (max_daily_dose > 0),
  max_duration_days           integer NOT NULL CHECK (max_duration_days >= 1),
  dose_unit                   text    NOT NULL,
  dose_amount                 numeric NOT NULL CHECK (dose_amount > 0),
  frequency_per_day           integer NOT NULL CHECK (frequency_per_day >= 1),
  duration_days               integer NOT NULL CHECK (duration_days >= 1),
  -- UNIDADES A DISPENSAR, que é outra coisa que a posologia. É este número que
  -- viaja em `ReserveStockRequest.items[].quantity`: meia caixa não existe no
  -- estoque, e por isso ele é inteiro e a dose não é.
  quantity                    integer NOT NULL CHECK (quantity > 0),
  substitution_refusal_reason text,
  PRIMARY KEY (prescription_id, line_number)
);

-- ───────────────────────────────────────────────────────────────────────────
-- DADOS DE REFERÊNCIA — determinísticos, sintéticos, sem relógio.
--
-- Nomes fechados e versionados, como o aviso do topo do README exige. Os
-- instantes são literais fixos.

INSERT INTO ehr.practitioners (id, full_name, crm, controlled_license, recorded_at) VALUES
  ('PRC-0001', 'Prescritor Sintetico Um',   'CRM/MG 100001', true,  '2026-01-01T00:00:00.000Z'),
  ('PRC-0002', 'Prescritor Sintetico Dois', 'CRM/MG 100002', false, '2026-01-01T00:00:00.000Z');

INSERT INTO ehr.medications
  (id, name, active_ingredient, controlled, max_daily_dose, max_duration_days, dose_unit, recorded_at) VALUES
  ('MED-00001', 'Medicamento Sintetico A', 'ING-0001', false, 2000, 30, 'mg', '2026-01-01T00:00:00.000Z'),
  ('MED-00002', 'Medicamento Sintetico B', 'ING-0002', false, 1000, 30, 'mg', '2026-01-01T00:00:00.000Z'),
  -- O medicamento cujo estoque é deliberadamente insuficiente na Farmácia (ver
  -- `007-pharmacy-fulfilment.sql`). Ele existe no catálogo clínico porque uma
  -- prescrição precisa poder nomeá-lo; o que falta é unidade na prateleira.
  ('MED-00003', 'Medicamento Sintetico C', 'ING-0003', false, 1500, 30, 'mg', '2026-01-01T00:00:00.000Z'),
  -- O medicamento a que PAT-0002 é alérgico. Cada fixture clínica fica num
  -- medicamento próprio de propósito: empilhar "estoque insuficiente" e
  -- "alergia" no mesmo item faria um teste que falha não dizer QUAL das duas
  -- regras disparou.
  ('MED-00004', 'Medicamento Sintetico D', 'ING-0004', false, 1200, 30, 'mg', '2026-01-01T00:00:00.000Z');

-- ING-0001 x ING-0002 interagem de forma GRAVE. É a invariante R2 do agregado
-- portado, e é o que torna "prescrever A e B juntos" uma recusa de domínio em
-- vez de um teste que nunca dispara.
INSERT INTO ehr.drug_interactions (one_ingredient, other_ingredient, severity) VALUES
  ('ING-0001', 'ING-0002', 'severe');

INSERT INTO ehr.health_plan_coverage (health_plan_id, active_ingredient) VALUES
  ('PLN-0001', 'ING-0001'),
  ('PLN-0001', 'ING-0002'),
  ('PLN-0001', 'ING-0003'),
  ('PLN-0001', 'ING-0004');

UPDATE ehr.patients SET health_plan_id = 'PLN-0001';
ALTER TABLE ehr.patients ALTER COLUMN health_plan_id SET NOT NULL;

-- PAT-0002 é alérgico a ING-0004 (MED-00004). É o insumo da recusa por R1, e
-- o ingrediente foi escolhido entre os que NÃO estão em nenhuma prescrição já
-- gravada: uma alergia a algo que o paciente já tomou faria o seed se
-- contradizer, e a leitura (`reconstitute`) não reavalia R1 de propósito.
INSERT INTO ehr.patient_allergies (patient_id, active_ingredient) VALUES
  ('PAT-0002', 'ING-0004');

-- ───────────────────────────────────────────────────────────────────────────
-- MIGRAÇÃO DAS DUAS LINHAS DA FASE 0, antes de as colunas antigas caírem.
--
-- `prescriber_crm` FICA, ao lado de `prescribed_by`. Não é duplicação: o CRM
-- gravado é o que valia NA EMISSÃO, e um prescritor pode mudar de registro. A
-- chave estrangeira aponta para quem prescreveu; a coluna de texto guarda o
-- que estava escrito na receita.

INSERT INTO ehr.prescription_items
  (prescription_id, line_number, medication_id, active_ingredient, controlled,
   max_daily_dose, max_duration_days, dose_unit, dose_amount, frequency_per_day,
   duration_days, quantity, substitution_refusal_reason)
SELECT p.id, 1, p.medication_id, m.active_ingredient, m.controlled,
       m.max_daily_dose, m.max_duration_days, m.dose_unit, 500, 2, 7, p.quantity, NULL
  FROM ehr.prescriptions p
  JOIN ehr.medications m ON m.id = p.medication_id;

UPDATE ehr.prescriptions p
   SET prescribed_by = r.id,
       issued_on     = p.recorded_at::date,
       saga_id       = 'SAGA-' || lpad(nextval('ehr.saga_number')::text, 5, '0')
  FROM ehr.practitioners r
 WHERE r.crm = p.prescriber_crm;

-- As duas linhas da Fase 0 consumiram PRE-00001 e PRE-00002, e PAT-0001 e
-- PAT-0002; as sequências começam onde elas pararam, para que a próxima
-- emissão seja PRE-00003 e o próximo cadastro, PAT-0003. `count(*)` e não um
-- literal: um literal e uma tabela que já não concordassem só apareceriam na
-- primeira violação de chave primária.
SELECT setval('ehr.prescription_number', (SELECT count(*) FROM ehr.prescriptions));
SELECT setval('ehr.patient_number', (SELECT count(*) FROM ehr.patients));

ALTER TABLE ehr.prescriptions ALTER COLUMN prescribed_by SET NOT NULL;
ALTER TABLE ehr.prescriptions ALTER COLUMN issued_on     SET NOT NULL;
ALTER TABLE ehr.prescriptions ALTER COLUMN saga_id       SET NOT NULL;
ALTER TABLE ehr.prescriptions ADD CONSTRAINT prescriptions_saga_id_unique UNIQUE (saga_id);

ALTER TABLE ehr.prescriptions DROP COLUMN medication_id;
ALTER TABLE ehr.prescriptions DROP COLUMN quantity;

-- `fulfilled` exige a dispensação que a produziu, e qualquer outro estado
-- proíbe que ela exista. Sem esta restrição o estado do fluxo seria uma
-- convenção da aplicação; com ela, uma gravação fora de ordem para no banco.
ALTER TABLE ehr.prescriptions ADD CONSTRAINT prescriptions_fulfilment_is_consistent
  CHECK ((status = 'fulfilled') = (dispensation_id IS NOT NULL));
