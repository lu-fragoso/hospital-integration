// O SEED, e o que faz dele uma afirmação verificável em vez de um comentário.
//
// Dois guardas diferentes moram aqui:
//
//   1. OS LITERAIS CONTRA O TEXTO DAS MIGRATIONS. `SEEDED_STOCK` existe porque
//      o benchmark consome estoque e precisa saber ao que voltar. Um literal
//      que pudesse divergir da migration faria o benchmark restaurar um
//      estoque que nunca existiu — e nada ficaria vermelho. Aqui os pares são
//      EXTRAÍDOS do SQL e comparados.
//   2. O MEDICAMENTO DE ESTOQUE DELIBERADAMENTE INSUFICIENTE, lido do banco de
//      verdade. O plano manda que ele nasça nesta fase, como insumo da
//      compensação da Fase 2. "Insuficiente" só significa alguma coisa contra
//      uma demanda, e a desigualdade entre os dois números é o que este
//      arquivo assere.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { connectAs } from './connection.ts'
import { localEnvironment, REPOSITORY_ROOT } from './environment.ts'
import { MIGRATIONS_DIRECTORY } from './migrations-directory.ts'
import { stripComments } from '../../../scripts/source-scan.ts'
import {
  resetToSeed,
  SEEDED_EXAMS,
  SEEDED_JOURNAL,
  SEEDED_PATIENTS,
  SEEDED_PRESCRIPTIONS,
  SEEDED_REPORTS,
  SEEDED_STOCK,
} from './fixture.ts'
import {
  ALLERGIC_PATIENT,
  ALLERGY_INGREDIENT,
  ALLERGY_MEDICATION,
  INSUFFICIENT_STOCK_DEMAND,
  INSUFFICIENT_STOCK_MEDICATION,
  INSUFFICIENT_STOCK_ON_HAND,
  SEEDED_HEALTH_PLAN,
  SEVERE_INTERACTION_PAIR,
} from './seed.ts'

const environment = localEnvironment()

/**
 * Os pares `(medication_id, quantity)` que as migrations gravam, extraídos do
 * TEXTO delas.
 *
 * O regex casa uma linha de `VALUES` de `pharmacy.stock_items`:
 * `('MED-00001', 'rótulo', 40, ...)`. A quantidade é o primeiro número depois
 * das duas cadeias.
 */
function stockFromMigrations(): readonly { medicationId: string; quantity: number }[] {
  const files = ['002-pharmacy-core-tables.sql', '007-pharmacy-fulfilment.sql']
  const found: { medicationId: string; quantity: number }[] = []
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIRECTORY, file), 'utf8')
    for (const match of sql.matchAll(/\('(MED-\d+)',\s*'[^']*',\s*(\d+)\s*[,)]/g)) {
      const medicationId = match[1]
      const quantity = match[2]
      if (medicationId === undefined || quantity === undefined) continue
      found.push({ medicationId, quantity: Number.parseInt(quantity, 10) })
    }
  }
  return found.sort((one, other) => one.medicationId.localeCompare(other.medicationId))
}

describe('the seeded constants are the ones the migrations write', () => {
  it('extracts a floor of rows from the migration text', () => {
    // Sem o piso, um regex que parasse de casar devolveria uma lista vazia e a
    // comparação seguinte seria verde contra nada.
    expect(stockFromMigrations().length).toBe(SEEDED_STOCK.length)
    expect(stockFromMigrations().length).toBeGreaterThanOrEqual(4)
  })

  it('matches SEEDED_STOCK pair for pair', () => {
    expect(stockFromMigrations()).toEqual(
      [...SEEDED_STOCK].map((item) => ({
        medicationId: item.medicationId,
        quantity: item.quantity,
      })),
    )
  })

  it('CONSTRUCTED FAILURE: the extraction notices a changed quantity', () => {
    // A falha construída para o próprio extrator: se o regex não lesse a
    // quantidade, o teste acima passaria com qualquer número na migration.
    const pretend = "INSERT INTO pharmacy.stock_items VALUES\n  ('MED-00099', 'Rotulo', 7, 0, 'x');"
    const matches = [...pretend.matchAll(/\('(MED-\d+)',\s*'[^']*',\s*(\d+)\s*[,)]/g)]
    expect(matches).toHaveLength(1)
    expect(matches[0]?.[2]).toBe('7')
  })
})

/**
 * Os pares `(exam_id, status)` que a migration 013 grava, extraídos do TEXTO
 * dela.
 *
 * Mesma defesa de `stockFromMigrations`: `SEEDED_EXAMS` é consumido pela
 * faxina, e um literal que pudesse divergir da migration faria o `resetToSeed`
 * restaurar um estado que nunca existiu — sem nada ficar vermelho.
 */
function examsFromMigrations(): readonly { examId: string; status: string }[] {
  const sql = readFileSync(join(MIGRATIONS_DIRECTORY, '013-laboratory-exams-and-reports.sql'), 'utf8')
  const found: { examId: string; status: string }[] = []
  for (const match of sql.matchAll(/\('(EXM-\d+)',\s*'[^']*',\s*'[^']*',\s*'([a-z]+)'/g)) {
    const examId = match[1]
    const status = match[2]
    if (examId === undefined || status === undefined) continue
    found.push({ examId, status })
  }
  return found.sort((one, other) => one.examId.localeCompare(other.examId))
}

describe('the seeded exams are the ones migration 013 writes', () => {
  it('extracts a floor of rows from the migration text', () => {
    // Sem o piso, um regex que parasse de casar devolveria lista vazia e a
    // comparação seguinte seria verde contra nada.
    expect(examsFromMigrations().length).toBe(SEEDED_EXAMS.length)
    expect(examsFromMigrations().length).toBeGreaterThanOrEqual(3)
  })

  it('matches SEEDED_EXAMS pair for pair', () => {
    expect(examsFromMigrations()).toEqual(
      [...SEEDED_EXAMS].map((exam) => ({ examId: exam.examId, status: exam.status })),
    )
  })

  it('seeds exactly one exam with no report, which is what the push path needs', () => {
    // `EXM-00002` nasce `collected` de propósito: um seed em que tudo já está
    // pronto não deixa nada para ficar pronto, e o caminho "resultado pronto"
    // não teria onde rodar.
    const collected = SEEDED_EXAMS.filter((exam) => exam.status === 'collected')
    expect(collected.length).toBeGreaterThanOrEqual(1)
    expect(SEEDED_REPORTS.length).toBe(
      SEEDED_EXAMS.filter((exam) => exam.status === 'resulted').length,
    )
  })

  it('CONSTRUCTED FAILURE: the extraction notices a changed status', () => {
    const pretend =
      "INSERT INTO laboratory.exams VALUES\n  ('EXM-00099', 'PAT-0001', 'PNL-0001', 'resulted', 'x');"
    const matches = [...pretend.matchAll(/\('(EXM-\d+)',\s*'[^']*',\s*'[^']*',\s*'([a-z]+)'/g)]
    expect(matches).toHaveLength(1)
    expect(matches[0]?.[2]).toBe('resulted')
  })
})

/**
 * Os `event_id` que a migration 017 grava no journal do modelo de leitura,
 * extraídos do TEXTO dela.
 *
 * Mesma defesa de `stockFromMigrations` e `examsFromMigrations`:
 * `SEEDED_JOURNAL` é consumido pela faxina — ela apaga o que NÃO está nessa
 * lista — e um literal que pudesse divergir da migration faria o
 * `resetToSeed` apagar um fato de seed ou preservar um fato de teste, sem nada
 * ficar vermelho.
 */
function journalFromMigrations(): readonly string[] {
  const sql = readFileSync(join(MIGRATIONS_DIRECTORY, '017-readmodel-projection.sql'), 'utf8')
  return [...stripComments(sql).matchAll(/'(EVT-SEED-\d+)'/g)]
    .map((match) => match[1] as string)
    .sort()
}

describe('the seeded journal is the one migration 017 writes', () => {
  it('extracts a floor of rows from the migration text', () => {
    expect(journalFromMigrations().length).toBe(SEEDED_JOURNAL.length)
    expect(journalFromMigrations().length).toBeGreaterThanOrEqual(6)
  })

  it('matches SEEDED_JOURNAL id for id', () => {
    expect(journalFromMigrations()).toEqual([...SEEDED_JOURNAL])
  })

  it('seeds the journal and NOT the answer table, which is what makes the rebuild honest', () => {
    // A migration escreve os FATOS, nunca as linhas de resposta. Se ela
    // escrevesse as linhas, o reprocessamento não as reproduziria — não há
    // evento que as produza — e o teste que separa CQRS de cache ficaria
    // vermelho com razão. Esta varredura é sobre o TEXTO: um `INSERT INTO
    // readmodel.patient_history` na migration quebra isto.
    const sql = stripComments(
      readFileSync(join(MIGRATIONS_DIRECTORY, '017-readmodel-projection.sql'), 'utf8'),
    )
    expect(sql).toContain('INSERT INTO readmodel.projection_journal')
    expect(sql).not.toContain('INSERT INTO readmodel.patient_history')
  })
})

describe('the medication with deliberately insufficient stock', () => {
  it('has strictly less on the shelf than the compensation scenario will ask for', () => {
    // É a desigualdade inteira. Igualar os dois números tornaria o estoque
    // SUFICIENTE, e o insumo da compensação da Fase 2 desapareceria sem nada
    // ficar vermelho — se não fosse por esta linha.
    expect(INSUFFICIENT_STOCK_ON_HAND).toBeLessThan(INSUFFICIENT_STOCK_DEMAND)
  })

  it('is on the shelf with exactly that quantity, read from the database', async () => {
    const client = await connectAs('pharmacy_app', environment)
    try {
      const result = await client.query<{ quantity: number; reserved: number }>(
        'SELECT quantity, reserved FROM pharmacy.stock_items WHERE medication_id = $1',
        [INSUFFICIENT_STOCK_MEDICATION],
      )
      expect(result.rows[0]?.quantity).toBe(INSUFFICIENT_STOCK_ON_HAND)
      expect(result.rows[0]?.reserved).toBe(0)
    } finally {
      await client.end()
    }
  })

  it('is CONSUMED by the compensation scenarios, which is what it was seeded for', () => {
    // A INVERSÃO DO TESTE DA FASE 1. Ele dizia "is used by nothing in this
    // phase, because there is no saga to exercise it" e asseria uma lista
    // VAZIA — o plano manda que o insumo nasça na Fase 1 e seja consumido na
    // Fase 2, e o teste foi escrito para ficar vermelho exatamente aqui.
    //
    // A VARREDURA É PELO NOME DA CONSTANTE, não pelo literal, e a diferença
    // importa: quem consome o insumo importa `INSUFFICIENT_STOCK_MEDICATION`
    // daqui, de modo que mudar o medicamento num lugar só é impossível. Um
    // cenário que escrevesse `'MED-00003'` à mão passaria a poder divergir do
    // seed sem nada ficar vermelho — e o teste abaixo proíbe isso.
    expect(mentioning('INSUFFICIENT_STOCK_MEDICATION')).toEqual([
      'e2e/prescription-flow.spec.ts',
      'packages/saga/compensation',
    ])
  })

  it('is never written as a literal outside the seed, so the two cannot diverge', () => {
    // O literal mora em DOIS lugares e só dois: a migration que o grava e
    // `seed.ts`, que o exporta. Nenhum caminho de código o escreve à mão.
    expect(mentioning(INSUFFICIENT_STOCK_MEDICATION)).toEqual([])
  })

  it('CONTROL: the same scan finds the medication the happy path does use', () => {
    // Sem este controle, as duas varreduras acima passariam verdes lendo zero
    // bytes — um caminho errado, um `readdirSync` que não encontra nada, e o
    // teste continuaria afirmando o que ele quer ouvir.
    expect(mentioning('MED-00001').length).toBeGreaterThan(0)
  })
})

/**
 * Onde o medicamento de estoque insuficiente PODE ser mencionado.
 *
 * A lista cobre o caminho da Fase 1 (que não pode citá-lo) e o da Fase 2 (que
 * tem de citá-lo). A ordem é a do array, e a asserção acima é literal.
 */
const PHASE_ONE_SOURCES = [
  'apps/ehr/src',
  'apps/pharmacy/src',
  'benchmark/patient-history',
  'e2e/prescription-flow.spec.ts',
  'packages/saga/compensation',
  'scripts/demo-prescription.ts',
] as const

/**
 * Onde o texto aparece, LIDO SEM OS COMENTÁRIOS.
 *
 * Tirar os comentários é o que faz a varredura responder sobre CÓDIGO. Os
 * arquivos da saga explicam, por extenso, que `MED-00003` tem uma unidade na
 * prateleira — e uma varredura que lesse a explicação diria que o literal está
 * escrito à mão no código, que é o contrário do que ela quer dizer. A mesma
 * função é usada pelo guarda de relógio e pelo do injetor de falha.
 */
function mentioning(needle: string): readonly string[] {
  return PHASE_ONE_SOURCES.filter((source) =>
    stripComments(readAllText(join(REPOSITORY_ROOT, source))).includes(needle),
  )
}

function readAllText(path: string): string {
  if (!statSync(path).isDirectory()) return readFileSync(path, 'utf8')
  let text = ''
  for (const entry of readdirSync(path)) {
    const child = join(path, entry)
    text += statSync(child).isDirectory() ? readAllText(child) : readFileSync(child, 'utf8')
  }
  return text
}

describe('the clinical fixtures each sit on their own medication', () => {
  it('keeps the allergy fixture and the stock fixture apart', () => {
    // Empilhar "estoque insuficiente" e "alergia" no mesmo item faria um teste
    // que falha não dizer qual das duas regras disparou.
    expect(ALLERGY_MEDICATION).not.toBe(INSUFFICIENT_STOCK_MEDICATION)
  })

  it('has the allergic patient and the ingredient in the database', async () => {
    const client = await connectAs('ehr_app', environment)
    try {
      const allergies = await client.query<{ active_ingredient: string }>(
        'SELECT active_ingredient FROM ehr.patient_allergies WHERE patient_id = $1',
        [ALLERGIC_PATIENT],
      )
      expect(allergies.rows.map((row) => row.active_ingredient)).toEqual([ALLERGY_INGREDIENT])

      const medication = await client.query<{ active_ingredient: string }>(
        'SELECT active_ingredient FROM ehr.medications WHERE id = $1',
        [ALLERGY_MEDICATION],
      )
      expect(medication.rows[0]?.active_ingredient).toBe(ALLERGY_INGREDIENT)

      const interaction = await client.query<{ severity: string }>(
        'SELECT severity FROM ehr.drug_interactions WHERE one_ingredient = $1 AND other_ingredient = $2',
        [SEVERE_INTERACTION_PAIR[0], SEVERE_INTERACTION_PAIR[1]],
      )
      expect(interaction.rows[0]?.severity).toBe('severe')

      const coverage = await client.query<{ total: string }>(
        'SELECT count(*)::text AS total FROM ehr.health_plan_coverage WHERE health_plan_id = $1',
        [SEEDED_HEALTH_PLAN],
      )
      expect(Number.parseInt(coverage.rows[0]?.total ?? '0', 10)).toBeGreaterThanOrEqual(4)
    } finally {
      await client.end()
    }
  })
})

describe('resetToSeed puts the database back where the migrations left it', () => {
  afterAll(async () => {
    await resetToSeed(environment)
  })

  it('needs five connections, with five roles, because no role reaches two schemas', async () => {
    // Não é trivialidade: é a evidência da §7.3 aparecendo até na faxina, e o
    // número SOBE a cada fronteira nova — dois na Fase 1, três na Fase 2 (o
    // mediador), quatro na Fase 3 (o Laboratório), cinco na Fase 4 (o modelo
    // de leitura). Cada fronteira é mais uma conexão em tudo o que precisa
    // atravessar o sistema inteiro — e o modelo de leitura, que resolve o
    // custo da LEITURA, não resolve este. O benchmark grava o número no
    // `results.json`.
    const report = await resetToSeed(environment)
    expect(report.connections).toBe(5)
    expect(report.roles).toEqual([
      'ehr_app',
      'pharmacy_app',
      'saga_app',
      'laboratory_app',
      'readmodel_app',
    ])
    expect(report.connections).toBe(report.roles.length)
  })

  it('puts the read model back at the state the migration left: empty answer, journal seeded', async () => {
    const readmodel = await connectAs('readmodel_app', environment)
    try {
      // O que uma execução deixa para trás: linhas de resposta aplicadas, uma
      // entrada de journal vinda do broker e a posição avançada.
      await readmodel.query(
        `INSERT INTO readmodel.patient_history (kind, entry_id, patient_id, status, linked_id)
         VALUES ('prescription', 'PRE-09999', 'PAT-0001', 'pending', NULL)`,
      )
      await readmodel.query(
        `INSERT INTO readmodel.projection_journal
           (event_id, event_type, correlation_id, occurred_at, payload_version, payload)
         VALUES ('EVT-EHR-09999', 'prescription.created', 'SAGA-09999',
                 '2026-03-01T00:00:00.000Z', 1, '{}')`,
      )
      await readmodel.query(
        "UPDATE readmodel.projection_state SET applied_position = 99 WHERE projection = 'patient_history'",
      )
      await resetToSeed(environment)

      const rows = await readmodel.query<{ total: string }>(
        'SELECT count(*)::text AS total FROM readmodel.patient_history',
      )
      expect(rows.rows[0]?.total).toBe('0')

      const journal = await readmodel.query<{ event_id: string }>(
        'SELECT event_id FROM readmodel.projection_journal ORDER BY position',
      )
      expect(journal.rows.map((row) => row.event_id)).toEqual([...SEEDED_JOURNAL])

      const state = await readmodel.query<{ applied_position: string }>(
        "SELECT applied_position::text FROM readmodel.projection_state WHERE projection = 'patient_history'",
      )
      expect(state.rows[0]?.applied_position).toBe('0')

      // A IDENTITY do journal volta ao ponto do seed: a próxima posição é a
      // sétima. Sem isto, duas execuções do benchmark gravariam posições
      // diferentes e nada no artefato ficaria estável.
      const next = await readmodel.query<{ value: string }>(
        `SELECT nextval(pg_get_serial_sequence('readmodel.projection_journal', 'position'))::text AS value`,
      )
      expect(next.rows[0]?.value).toBe(String(SEEDED_JOURNAL.length + 1))
    } finally {
      await readmodel.end()
    }
    await resetToSeed(environment)
  })

  it('puts the laboratory back where the migration left it, exams and reports', async () => {
    const laboratory = await connectAs('laboratory_app', environment)
    try {
      // Um exame pedido e resultado DEPOIS da migration: é o que uma
      // demonstração deixa para trás, e é o que a faxina tem de desfazer.
      await laboratory.query(
        `INSERT INTO laboratory.exams (id, patient_id, panel_code, status, requested_on, recorded_at)
         VALUES ('EXM-09999', 'PAT-0001', 'PNL-0001', 'collected', '2026-03-01',
                 '2026-03-01T00:00:00.000Z')`,
      )
      await laboratory.query(
        "UPDATE laboratory.exams SET status = 'resulted' WHERE id = 'EXM-00002'",
      )
      await resetToSeed(environment)

      const exams = await laboratory.query<{ id: string; status: string }>(
        'SELECT id, status FROM laboratory.exams ORDER BY id',
      )
      expect(exams.rows).toEqual(
        [...SEEDED_EXAMS].map((exam) => ({ id: exam.examId, status: exam.status })),
      )
      const reports = await laboratory.query<{ id: string }>(
        'SELECT id FROM laboratory.reports ORDER BY id',
      )
      expect(reports.rows.map((row) => row.id)).toEqual([...SEEDED_REPORTS])

      // As sequências voltam ao ponto do seed: o próximo exame é EXM-00004 e
      // o próximo laudo é RPT-00002. É isto que permite ao benchmark e à
      // demonstração publicarem identificadores literais.
      const next = await laboratory.query<{ exam: string; report: string }>(
        `SELECT nextval('laboratory.exam_number')::text AS exam,
                nextval('laboratory.report_number')::text AS report`,
      )
      expect(next.rows[0]).toEqual({ exam: '4', report: '2' })
    } finally {
      await laboratory.end()
    }
    // A sequência foi consumida pela asserção acima; devolve o banco ao seed
    // para o próximo arquivo da suíte.
    await resetToSeed(environment)
  })

  it('removes what was created and keeps what the migration seeded', async () => {
    const ehr = await connectAs('ehr_app', environment)
    try {
      await ehr.query(
        `INSERT INTO ehr.patients (id, full_name, recorded_at, health_plan_id)
         VALUES ('PAT-9999', 'Paciente Temporario', '2026-01-01T00:00:00.000Z', 'PLN-0001')`,
      )
      await resetToSeed(environment)
      const patients = await ehr.query<{ id: string }>('SELECT id FROM ehr.patients ORDER BY id')
      expect(patients.rows.map((row) => row.id)).toEqual([...SEEDED_PATIENTS])
      const prescriptions = await ehr.query<{ id: string; status: string }>(
        'SELECT id, status FROM ehr.prescriptions ORDER BY id',
      )
      expect(prescriptions.rows.map((row) => row.id)).toEqual([...SEEDED_PRESCRIPTIONS])
      expect(prescriptions.rows.every((row) => row.status === 'pending')).toBe(true)
    } finally {
      await ehr.end()
    }
  })

  it('restores the stock and rewinds the sequences', async () => {
    const pharmacy = await connectAs('pharmacy_app', environment)
    try {
      await pharmacy.query(
        "UPDATE pharmacy.stock_items SET quantity = 1, reserved = 1 WHERE medication_id = 'MED-00001'",
      )
      await resetToSeed(environment)
      const stock = await pharmacy.query<{ medication_id: string; quantity: number; reserved: number }>(
        'SELECT medication_id, quantity, reserved FROM pharmacy.stock_items ORDER BY medication_id',
      )
      expect(stock.rows).toEqual(
        [...SEEDED_STOCK].map((item) => ({
          medication_id: item.medicationId,
          quantity: item.quantity,
          reserved: 0,
        })),
      )
      // A sequência volta ao começo: a próxima reserva é RSV-00001 de novo. É
      // isto que permite ao benchmark publicar identificadores literais.
      const next = await pharmacy.query<{ value: string }>(
        "SELECT nextval('pharmacy.reservation_number')::text AS value",
      )
      expect(next.rows[0]?.value).toBe('1')
    } finally {
      await pharmacy.end()
    }
  })
})
