// A EMISSÃO — o agregado portado avaliando as invariantes contra o schema
// `ehr` de verdade.
//
// O que estes testes provam que um teste de "não lançou" não provaria: quando
// o domínio RECUSA, a transação inteira cai. Não fica prescrição, não fica
// item e NÃO FICA LINHA DE OUTBOX. Um evento publicado para uma prescrição que
// não existe seria a pior forma de o outbox "funcionar".
import { sql } from 'kysely'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { databaseFor, localEnvironment, poolAs, resetToSeed } from '@hospital/persistence'
import { CountingClock, SequenceIdFactory, readPendingOutbox } from '@hospital/messaging'
import { parsePrescriptionCreated } from '@hospital/contracts'
import { PrescriptionRejected } from '@hospital/domain'
import type { EhrDatabase } from './database.ts'
import { issuePrescription, type IssueDependencies, type IssuePrescriptionCommand } from './issue-prescription.ts'
import { MedicationNotInCatalogue, UnknownPatient, UnknownPractitioner } from './errors.ts'
import { prescriptionsOf } from './queries.ts'

const environment = localEnvironment()
const pool = poolAs('ehr_app', environment)
const database = databaseFor<EhrDatabase>('ehr_app', pool, environment)

function dependencies(): IssueDependencies {
  return {
    database,
    clock: CountingClock.from('2026-03-01T09:00:00.000Z'),
    prescriptionIds: new SequenceIdFactory('prescription_number', 'PRE-', 5),
    sagaIds: new SequenceIdFactory('saga_number', 'SAGA-', 5),
    eventIds: new SequenceIdFactory('event_number', 'EVT-EHR-', 5),
  }
}

/** Uma prescrição aceitável: MED-00001, dentro dos limites, paciente sem alergia a ING-0001. */
function command(overrides: Partial<IssuePrescriptionCommand> = {}): IssuePrescriptionCommand {
  return {
    patientId: 'PAT-0001',
    prescriberCrm: 'CRM/MG 100001',
    issuedOn: '2026-03-01',
    lines: [
      {
        medicationId: 'MED-00001',
        dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
        quantity: 2,
        substitutionRefusalReason: null,
      },
    ],
    ...overrides,
  }
}

async function counts(): Promise<{ prescriptions: number; items: number; outbox: number }> {
  const result = await sql<{ prescriptions: string; items: string; outbox: string }>`
    SELECT (SELECT count(*) FROM prescriptions)::text      AS prescriptions,
           (SELECT count(*) FROM prescription_items)::text AS items,
           (SELECT count(*) FROM outbox)::text             AS outbox
  `.execute(database)
  const row = result.rows[0]
  if (row === undefined) throw new Error('the count query returned no row')
  return {
    prescriptions: Number.parseInt(row.prescriptions, 10),
    items: Number.parseInt(row.items, 10),
    outbox: Number.parseInt(row.outbox, 10),
  }
}

beforeEach(async () => {
  await resetToSeed(environment)
})

afterAll(async () => {
  await resetToSeed(environment)
  await database.destroy()
})

describe('a prescription the domain accepts', () => {
  it('is stored pending, with its identity from the sequence', async () => {
    const issued = await issuePrescription(dependencies(), command())
    expect(issued).toEqual({
      prescriptionId: 'PRE-00003',
      sagaId: 'SAGA-00003',
      status: 'pending',
      eventId: 'EVT-EHR-00001',
    })
    const stored = (await prescriptionsOf(database, 'PAT-0001')).find(
      (prescription) => prescription.prescriptionId === 'PRE-00003',
    )
    expect(stored?.status).toBe('pending')
    expect(stored?.dispensationId).toBeNull()
    expect(stored?.sagaId).toBe('SAGA-00003')
  })

  it('copies the clinical limits into the line, by value', async () => {
    // `PrescribedMedication` no domínio. Sem a cópia, um medicamento que
    // mudasse de limite amanhã faria uma receita de ontem ser recusada ao ser
    // LIDA — a leitura reescreveria o passado.
    await issuePrescription(dependencies(), command())
    const line = await database
      .selectFrom('prescription_items')
      .selectAll()
      .where('prescription_id', '=', 'PRE-00003')
      .executeTakeFirst()
    expect(line?.active_ingredient).toBe('ING-0001')
    expect(line?.controlled).toBe(false)
    expect(line?.max_daily_dose).toBe('2000')
    expect(line?.max_duration_days).toBe(30)
    expect(line?.quantity).toBe(2)
    expect(line?.dose_amount).toBe('500')
  })

  it('writes state and event in the same transaction, and the event parses as the contract', async () => {
    await issuePrescription(dependencies(), command())
    const pending = await readPendingOutbox(database, 10)
    expect(pending).toHaveLength(1)
    const envelope = parsePrescriptionCreated(pending[0])
    expect(envelope.eventType).toBe('prescription.created')
    expect(envelope.correlationId).toBe('SAGA-00003')
    expect(envelope.payload).toEqual({
      prescriptionId: 'PRE-00003',
      patientId: 'PAT-0001',
      prescriberCrm: 'CRM/MG 100001',
      lines: [{ medicationId: 'MED-00001', quantity: 2 }],
    })
  })

  it('takes the day from the request and never from the clock', async () => {
    // `issued_on` é fato clínico, não carimbo. Se ele viesse do relógio, uma
    // receita retroativa seria impossível e o artefato versionado do benchmark
    // mudaria de um dia para o outro.
    await issuePrescription(dependencies(), command({ issuedOn: '2025-12-31' }))
    const stored = await database
      .selectFrom('prescriptions')
      .select('issued_on')
      .where('id', '=', 'PRE-00003')
      .executeTakeFirst()
    expect(stored?.issued_on).toBe('2025-12-31')
  })
})

describe('a prescription the domain refuses leaves nothing behind', () => {
  const before = { prescriptions: 2, items: 2, outbox: 0 }

  async function refusal(
    overrides: Partial<IssuePrescriptionCommand>,
  ): Promise<PrescriptionRejected> {
    const error = await issuePrescription(dependencies(), command(overrides)).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(PrescriptionRejected)
    if (!(error instanceof PrescriptionRejected)) throw new Error('unreachable')
    // A asserção que vale: NADA foi gravado. Um teste que só olhasse a exceção
    // passaria igualmente com meia prescrição no banco.
    expect(await counts()).toEqual(before)
    return error
  }

  it('R1 — refuses an ingredient the patient is allergic to', async () => {
    const error = await refusal({
      patientId: 'PAT-0002',
      prescriberCrm: 'CRM/MG 100002',
      lines: [
        {
          medicationId: 'MED-00004',
          dosage: { amount: 100, unit: 'mg', frequencyPerDay: 1, durationDays: 5 },
          quantity: 1,
          substitutionRefusalReason: null,
        },
      ],
    })
    expect(error.code).toBe('ALLERGY_CONFLICT')
  })

  it('R2 — refuses two ingredients that interact severely in the same prescription', async () => {
    const error = await refusal({
      lines: [
        {
          medicationId: 'MED-00001',
          dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
          quantity: 2,
          substitutionRefusalReason: null,
        },
        {
          medicationId: 'MED-00002',
          dosage: { amount: 250, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
          quantity: 1,
          substitutionRefusalReason: null,
        },
      ],
    })
    expect(error.code).toBe('DRUG_INTERACTION')
  })

  it('R3 — refuses a duration above the maximum of the medication', async () => {
    const error = await refusal({
      lines: [
        {
          medicationId: 'MED-00001',
          dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 31 },
          quantity: 2,
          substitutionRefusalReason: null,
        },
      ],
    })
    expect(error.code).toBe('MAX_DURATION_EXCEEDED')
  })

  it('R5 — refuses a daily dose above the maximum of the medication', async () => {
    const error = await refusal({
      lines: [
        {
          medicationId: 'MED-00001',
          dosage: { amount: 1_500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
          quantity: 2,
          substitutionRefusalReason: null,
        },
      ],
    })
    expect(error.code).toBe('DAILY_DOSE_EXCEEDED')
  })

  it('R9 — refuses a justification on an ingredient the plan already covers', async () => {
    const error = await refusal({
      lines: [
        {
          medicationId: 'MED-00001',
          dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
          quantity: 2,
          substitutionRefusalReason: 'o paciente nao tolera o generico deste principio ativo',
        },
      ],
    })
    expect(error.code).toBe('UNNECESSARY_SUBSTITUTION_REASON')
  })

  it('CONTROL: at the exact limit of dose and duration, the domain accepts', async () => {
    // O outro lado das recusas R3 e R5. Sem este controle, as duas passariam
    // igualmente se o agregado recusasse TUDO.
    const issued = await issuePrescription(
      dependencies(),
      command({
        lines: [
          {
            medicationId: 'MED-00001',
            dosage: { amount: 1_000, unit: 'mg', frequencyPerDay: 2, durationDays: 30 },
            quantity: 2,
            substitutionRefusalReason: null,
          },
        ],
      }),
    )
    expect(issued.prescriptionId).toBe('PRE-00003')
  })
})

describe('the prescribing context is complete or the emission stops', () => {
  it('refuses an unknown patient', async () => {
    await expect(
      issuePrescription(dependencies(), command({ patientId: 'PAT-9999' })),
    ).rejects.toBeInstanceOf(UnknownPatient)
  })

  it('refuses an unknown prescriber', async () => {
    await expect(
      issuePrescription(dependencies(), command({ prescriberCrm: 'CRM/SP 999999' })),
    ).rejects.toBeInstanceOf(UnknownPractitioner)
  })

  it('refuses a medication that is not in the clinical catalogue', async () => {
    // Montar o contexto pela metade faria o agregado avaliar menos regras do
    // que ele promete — e uma invariante que não dispara é pior que ausente,
    // porque ela aparece no diagrama.
    await expect(
      issuePrescription(
        dependencies(),
        command({
          lines: [
            {
              medicationId: 'MED-99999',
              dosage: { amount: 1, unit: 'mg', frequencyPerDay: 1, durationDays: 1 },
              quantity: 1,
              substitutionRefusalReason: null,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(MedicationNotInCatalogue)
  })
})

describe('the declared cost of early identity', () => {
  it('leaves a hole in the sequence when an emission is refused', async () => {
    // O agregado portado recebe a identidade ANTES de validar, e o comentário
    // dele declara a consequência: "uma emissão recusada consome uma
    // identidade e deixa um buraco na sequência". Isto é esse custo, exercido.
    // Sem o teste, a frase seria uma observação; com ele, é comportamento.
    await expect(
      issuePrescription(
        dependencies(),
        command({
          lines: [
            {
              medicationId: 'MED-00001',
              dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 31 },
              quantity: 2,
              substitutionRefusalReason: null,
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(PrescriptionRejected)

    const issued = await issuePrescription(dependencies(), command())
    expect(issued.prescriptionId).toBe('PRE-00004')
  })
})
