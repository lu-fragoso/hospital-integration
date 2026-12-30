-- apply-as: laboratory_app
--
-- O TERCEIRO SERVIÇO, aplicado pelo seu próprio dono.
--
-- O schema `laboratory` e o role `laboratory_app` existem desde a migration
-- 000: a Fase 0 criou a FRONTEIRA de todos os serviços de uma vez, de
-- propósito, porque criar fronteira depois significa mexer em permissão com
-- dado dentro. O que chega aqui são as TABELAS — e a primeira linha deste
-- arquivo é o que faz o runner conectar como `laboratory_app` e asserir
-- `current_user` antes de executar. Nenhuma concessão cruzada é pedida e
-- nenhuma é dada: `laboratory_app` não alcança `ehr` nem `pharmacy`, e os dois
-- não alcançam este schema.
--
-- A CONSEQUÊNCIA MEDIDA está em `benchmark/patient-history/`: a pergunta
-- "histórico completo do paciente" passou a atravessar TRÊS serviços, e o
-- `JOIN` que a responderia agora é recusado em dois lugares em vez de um.
--
-- ───────────────────────────────────────────────────────────────────────────
-- POR QUE CINCO TABELAS E NÃO UMA.
--
-- A visão composta de um exame é o que o GraphQL desta fase serve, e ela tem
-- profundidade de verdade: exame → painel → analitos, e exame → laudo →
-- medições. Uma tabela só, com tudo desnormalizado, não teria o N+1 que o
-- repositório irmão mediu (51 chamadas de repositório para listar 50 exames,
-- 2 com DataLoader) — e o serviço nasceria com um DataLoader que não resolve
-- problema nenhum, o que é pior do que não ter. A forma do dado é o que torna
-- a decisão material.
--
-- ───────────────────────────────────────────────────────────────────────────
-- NENHUMA COLUNA DE DOMÍNIO TEM `DEFAULT now()`.
--
-- A regra de determinismo do plano, por extenso: o instante vem da aplicação,
-- do `Clock` injetado. Com `now()` no default, duas execuções do benchmark
-- gravariam linhas diferentes e o `git diff --exit-code` do CI ficaria
-- vermelho sem ninguém ter mudado nada. A exceção declarada é a trilha de
-- auditoria, que é de outro schema e de outro dono.
--
-- `requested_on` e `reported_on` são `date` e não `timestamptz` porque são
-- DIAS DE CALENDÁRIO — o dia em que o exame foi pedido é o mesmo em Belém e em
-- Brasília. Ver `packages/persistence/src/type-parsers.ts` para o parser que
-- impede o dia de andar.

CREATE SEQUENCE laboratory.exam_number;
CREATE SEQUENCE laboratory.report_number;

-- O catálogo: o que um painel é, e quais analitos ele mede.
CREATE TABLE laboratory.panels (
  code         text PRIMARY KEY,
  name         text NOT NULL,
  specimen     text NOT NULL CHECK (specimen IN ('blood', 'urine')),
  recorded_at  timestamptz NOT NULL
);

CREATE TABLE laboratory.analytes (
  code             text PRIMARY KEY,
  panel_code       text NOT NULL REFERENCES laboratory.panels (code),
  name             text NOT NULL,
  unit             text NOT NULL,
  -- A faixa de referência é `numeric` e sai do driver como TEXTO, como toda
  -- coluna `numeric` deste repositório: decimal exato não vira binário num
  -- parser global. Ver `type-parsers.ts`.
  reference_low    numeric(10, 3) NOT NULL,
  reference_high   numeric(10, 3) NOT NULL,
  -- A ordem em que os analitos aparecem no laudo. Explícita porque a resposta
  -- do GraphQL é contada byte a byte pelo benchmark, e sem ela o Postgres
  -- poderia devolver duas ordens em duas execuções.
  position         integer NOT NULL,
  CHECK (reference_low < reference_high),
  UNIQUE (panel_code, position)
);

CREATE TABLE laboratory.exams (
  id           text PRIMARY KEY,
  -- O LABORATÓRIO CONHECE O PACIENTE, e a Farmácia não. A assimetria não é
  -- descuido: um exame é PEDIDO PARA UM PACIENTE, e uma dispensação é feita
  -- CONTRA UMA RECEITA. Ela é o que faz o fan-out da §7.3 deixar de ser uma
  -- corrente e virar um grafo — a chamada ao Laboratório não depende da
  -- resposta do Prontuário, e a chamada à Farmácia depende.
  --
  -- NÃO HÁ CHAVE ESTRANGEIRA para `ehr.patients`, e não pode haver: o
  -- Postgres recusaria a referência porque `laboratory_app` não enxerga o
  -- schema `ehr`. É a fronteira aparecendo no DDL, não uma simplificação.
  patient_id   text NOT NULL,
  panel_code   text NOT NULL REFERENCES laboratory.panels (code),
  status       text NOT NULL CHECK (status IN ('collected', 'resulted')),
  requested_on date NOT NULL,
  recorded_at  timestamptz NOT NULL
);

CREATE INDEX exams_by_patient ON laboratory.exams (patient_id, id);

CREATE TABLE laboratory.reports (
  id           text PRIMARY KEY,
  -- UM laudo por exame. A unicidade é do banco e não do serviço: "resultado
  -- pronto" é um fato que acontece uma vez, e uma segunda emissão é defeito,
  -- não reemissão.
  exam_id      text NOT NULL UNIQUE REFERENCES laboratory.exams (id),
  conclusion   text NOT NULL,
  signed_by    text NOT NULL,
  reported_on  date NOT NULL,
  recorded_at  timestamptz NOT NULL
);

CREATE TABLE laboratory.measurements (
  report_id     text NOT NULL REFERENCES laboratory.reports (id),
  analyte_code  text NOT NULL REFERENCES laboratory.analytes (code),
  value         numeric(10, 3) NOT NULL,
  PRIMARY KEY (report_id, analyte_code)
);

-- ───────────────────────────────────────────────────────────────────────────
-- SEED — determinístico, sintético, sem relógio.
--
-- Nomes fechados e versionados, como o aviso do topo do README exige, e
-- instantes literais. O seed existe pelo mesmo motivo que o do Prontuário: o
-- `JOIN` negado tem de ser negado por PERMISSÃO e não por ausência de dado, e
-- o fan-out tem de ter o que compor.
--
-- `EXM-00002` fica `collected` DE PROPÓSITO. Ele é o exame sem laudo, e é
-- contra ele que o teste do caminho "resultado pronto" roda — um seed em que
-- tudo já está pronto não deixa nada para ficar pronto.

INSERT INTO laboratory.panels (code, name, specimen, recorded_at) VALUES
  ('PNL-0001', 'Painel Sintetico A', 'blood', '2026-01-01T00:00:00.000Z'),
  ('PNL-0002', 'Painel Sintetico B', 'urine', '2026-01-01T00:00:00.000Z');

INSERT INTO laboratory.analytes
  (code, panel_code, name, unit, reference_low, reference_high, position) VALUES
  ('ANA-0001', 'PNL-0001', 'Analito Sintetico A1', 'g/dL',    12.000,  16.000, 1),
  ('ANA-0002', 'PNL-0001', 'Analito Sintetico A2', '10^3/uL',  4.000,  11.000, 2),
  ('ANA-0003', 'PNL-0002', 'Analito Sintetico B1', 'mg/dL',   70.000,  99.000, 1);

INSERT INTO laboratory.exams
  (id, patient_id, panel_code, status, requested_on, recorded_at) VALUES
  ('EXM-00001', 'PAT-0001', 'PNL-0001', 'resulted',  '2026-01-03', '2026-01-03T00:00:00.000Z'),
  ('EXM-00002', 'PAT-0001', 'PNL-0002', 'collected', '2026-01-04', '2026-01-04T00:00:00.000Z'),
  ('EXM-00003', 'PAT-0002', 'PNL-0001', 'collected', '2026-01-05', '2026-01-05T00:00:00.000Z');

INSERT INTO laboratory.reports
  (id, exam_id, conclusion, signed_by, reported_on, recorded_at) VALUES
  ('RPT-00001', 'EXM-00001', 'Within the synthetic reference range', 'CRM/MG 100001',
   '2026-01-06', '2026-01-06T00:00:00.000Z');

INSERT INTO laboratory.measurements (report_id, analyte_code, value) VALUES
  ('RPT-00001', 'ANA-0001', 13.500),
  ('RPT-00001', 'ANA-0002',  7.200);

-- As sequências ficam onde o seed as deixa: o próximo exame é `EXM-00004` e o
-- próximo laudo é `RPT-00002`. `setval(seq, n)` deixa o PRÓXIMO `nextval` em
-- n+1, que é exatamente o que se quer aqui.
SELECT setval('laboratory.exam_number',   (SELECT count(*) FROM laboratory.exams)),
       setval('laboratory.report_number', (SELECT count(*) FROM laboratory.reports));
