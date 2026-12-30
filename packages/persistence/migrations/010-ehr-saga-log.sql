-- apply-as: ehr_app
--
-- O LOG DE SAGA DO PRONTUÁRIO — o fragmento que ELE escreve quando a saga é
-- coreografada.
--
-- QUEM ESCREVE NO LOG É QUEM EXECUTA O PASSO. Essa é a regra, e ela é a única
-- diferença estrutural entre as duas variantes no banco:
--
--   * na ORQUESTRAÇÃO quem executa é o mediador, e as sete entradas de uma
--     saga ficam em `saga.saga_log`, alcançáveis por um role só;
--   * na COREOGRAFIA quem executa é cada serviço, e as entradas ficam partidas
--     entre `ehr.saga_log` e `pharmacy.saga_log` — que nenhum role alcança ao
--     mesmo tempo, pela mesma recusa `42501` da §7.3.
--
-- Isto não foi desenhado para a medição; é consequência de "nenhum componente
-- conhece a sequência". Um log central na coreografia exigiria alguém que
-- soubesse quando a saga começa e quando ela acaba, e esse alguém seria um
-- orquestrador com outro nome.
--
-- O MESMO DDL É APLICADO EM `pharmacy` (011) E EM `saga` (012), e
-- `packages/persistence/src/database.spec.ts` compara as três definições
-- coluna a coluna contra o catálogo do Postgres. A duplicação é consequência
-- da fronteira: cada migration é aplicada por UM role, e são três donos.
--
-- NENHUM `DEFAULT now()`. `recorded_at` vem do `Clock` injetado, como em toda
-- tabela de domínio deste repositório — sem isso nenhum teste de saga consegue
-- pinar uma ordem.

CREATE TABLE ehr.saga_log (
  -- `SAGA-00003` na coreografia, `SAGA-O-00001` na orquestração. O prefixo
  -- nomeia QUEM ALOCOU o identificador, exatamente como `EVT-EHR-` e
  -- `EVT-PHA-` já fazem: na coreografia quem aloca é o Prontuário, na
  -- orquestração é o mediador. Dois alocadores com o mesmo prefixo produziriam
  -- `SAGA-00001` duas vezes, e `prescriptions.saga_id` é UNIQUE.
  saga_id     text NOT NULL,
  -- Ordem de GRAVAÇÃO dentro deste fragmento. Não é ordem de acontecimento
  -- entre serviços: ordem sob broker real não é determinística, e nenhum teste
  -- deste repositório assere ordem de chegada.
  sequence    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  variant     text NOT NULL CHECK (variant IN ('orchestration', 'choreography')),
  -- O nome do passo, em inglês, como `packages/saga/steps/` o declara:
  -- `ReserveStock`, `ReleaseReservation`, … Texto e não enum: um passo novo
  -- (a Fase 2 mede quantos serviços mudam para acrescentar um quinto) não deve
  -- exigir migration para ser registrado.
  step        text NOT NULL,
  -- `forward` ou `compensation`. DECLARADO pelo passo, não derivado do nome:
  -- derivar do nome faria "Cancel..." e "Release..." virarem convenção de
  -- escrita, e a primeira compensação com outro verbo seria registrada como
  -- passo para a frente sem nada ficar vermelho.
  kind        text NOT NULL CHECK (kind IN ('forward', 'compensation')),
  -- Qual tentativa produziu esta entrada. Contagem, nunca tempo.
  attempt     integer NOT NULL CHECK (attempt >= 1),
  outcome     text NOT NULL CHECK (outcome IN (
                'started', 'completed', 'failed', 'compensation_failed', 'concluded')),
  -- Diagnóstico para quem lê, nunca entrada de decisão: nenhum consumidor
  -- ramifica sobre este texto.
  detail      text,
  recorded_at timestamptz NOT NULL
);

-- A consulta que todo mundo faz é "o log desta saga, em ordem". O índice é
-- sobre as duas colunas porque ordenar depois de filtrar é o que a leitura faz.
CREATE INDEX saga_log_by_saga ON ehr.saga_log (saga_id, sequence);
