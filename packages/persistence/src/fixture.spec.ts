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
import {
  resetToSeed,
  SEEDED_PATIENTS,
  SEEDED_PRESCRIPTIONS,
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

  it('is used by nothing in this phase, because there is no saga to exercise it', () => {
    // O plano é explícito: o insumo NASCE aqui e é CONSUMIDO na Fase 2. Um
    // caminho da Fase 1 que o usasse faria uma falha de estoque parecer
    // compensação, que é a armadilha nº 1 do projeto na sua forma local.
    expect(mentioning(INSUFFICIENT_STOCK_MEDICATION)).toEqual([])
  })

  it('CONTROL: the same scan DOES find the medication the phase does use', () => {
    // Sem este controle, a varredura acima passaria verde lendo zero bytes —
    // um caminho errado, um `readdirSync` que não encontra nada, e o teste
    // continuaria dizendo "não é usado por ninguém".
    expect(mentioning('MED-00001').length).toBeGreaterThan(0)
  })
})

/** Os caminhos que não podem mencionar o medicamento da Fase 2. */
const PHASE_ONE_SOURCES = [
  'apps/ehr/src',
  'apps/pharmacy/src',
  'benchmark/patient-history',
  'scripts/demo-prescription.ts',
] as const

function mentioning(needle: string): readonly string[] {
  return PHASE_ONE_SOURCES.filter((source) =>
    readAllText(join(REPOSITORY_ROOT, source)).includes(needle),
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

  it('needs two connections, with two roles, because no role reaches both schemas', async () => {
    // Não é trivialidade: é a evidência da §7.3 aparecendo até na faxina. O
    // benchmark grava este número no `results.json`.
    const report = await resetToSeed(environment)
    expect(report.connections).toBe(2)
    expect(report.roles).toEqual(['ehr_app', 'pharmacy_app'])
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
