// A EMISSÃO DE UMA PRESCRIÇÃO — o caso de uso em forma DDD.
//
// A decisão D1 do plano dá ao `ehr` a forma DDD (agregado, objetos de valor,
// serviço de domínio) e à Farmácia camadas finas, porque é aqui que as regras
// são densas. Este arquivo é a borda: ele carrega o contexto, chama
// `Prescription.issue` e GRAVA O QUE O AGREGADO DEVOLVEU. Nenhuma regra
// clínica é avaliada aqui — se uma aparecesse, ela estaria em dois lugares, e
// o guarda de deriva do domínio não teria como ver o segundo.
//
// A TRANSAÇÃO COBRE TRÊS COISAS: a prescrição, os seus itens e a linha de
// outbox com `prescription.created`. É o outbox transacional da fase, e é o
// que faz "não existe estado sem evento" ser verdade em vez de intenção.
//
// O QUE O DOMÍNIO PORTADO NÃO MODELA, e por isso viaja ao lado dele:
// `quantity`, as UNIDADES A DISPENSAR. O agregado conhece posologia (dose,
// frequência, duração), que é fato clínico; quantas caixas saem da prateleira
// é fato de abastecimento. Acrescentá-lo ao agregado exigiria mudá-lo no
// `clean-vs-ddd`, medi-lo lá e re-portá-lo aqui com o SHA novo — que é
// exatamente a disciplina que `docs/traceability.json` impõe, e não é desta
// fase. Então ele entra no pedido, é gravado na linha e viaja no evento.
import type { Kysely } from 'kysely'
import {
  Dosage,
  MedicationId,
  Prescription,
  PrescriptionDate,
  PrescriptionId,
  SubstitutionRefusalReason,
  type PrescriptionLine,
} from '@hospital/domain'
import { parsePrescriptionCreated, type PrescriptionLineContract } from '@hospital/contracts'
import { appendToOutbox, isoUtc, type Clock, type IdFactory } from '@hospital/messaging'
import type { EhrDatabase } from './database.ts'
import { loadPrescribingContext } from './prescribing-context.ts'

export const PAYLOAD_VERSION = 1

export interface PrescriptionLineRequest {
  readonly medicationId: string
  readonly dosage: {
    readonly amount: number
    readonly unit: string
    readonly frequencyPerDay: number
    readonly durationDays: number
  }
  /** Unidades a dispensar. Ver o comentário do topo. */
  readonly quantity: number
  readonly substitutionRefusalReason: string | null
}

export interface IssuePrescriptionCommand {
  readonly patientId: string
  readonly prescriberCrm: string
  /** `YYYY-MM-DD`. Vem do pedido, nunca do relógio: é fato clínico, não carimbo. */
  readonly issuedOn: string
  readonly lines: readonly PrescriptionLineRequest[]
}

export interface IssuedPrescription {
  readonly prescriptionId: string
  readonly sagaId: string
  readonly status: 'pending'
  readonly eventId: string
}

export interface IssueDependencies {
  readonly database: Kysely<EhrDatabase>
  readonly clock: Clock
  readonly prescriptionIds: IdFactory
  readonly sagaIds: IdFactory
  readonly eventIds: IdFactory
}

export async function issuePrescription(
  dependencies: IssueDependencies,
  command: IssuePrescriptionCommand,
): Promise<IssuedPrescription> {
  return dependencies.database.transaction().execute(async (transaction) => {
    const context = await loadPrescribingContext(
      transaction,
      command.patientId,
      command.prescriberCrm,
      command.lines.map((line) => line.medicationId),
    )

    // A identidade vem ANTES da validação, como o agregado portado exige
    // (identidade antecipada, alocada pelo repositório). O custo está
    // declarado lá: uma emissão recusada consome um número e deixa um buraco
    // na sequência.
    const prescriptionId = await dependencies.prescriptionIds.next(transaction)
    const sagaId = await dependencies.sagaIds.next(transaction)

    const lines: PrescriptionLine[] = command.lines.map((line) => ({
      medicationId: MedicationId.of(line.medicationId),
      dosage: Dosage.of(line.dosage),
      substitutionRefusalReason:
        line.substitutionRefusalReason === null
          ? null
          : SubstitutionRefusalReason.of(line.substitutionRefusalReason),
    }))

    // AQUI as regras R1..R10 disparam. Uma recusa sai como exceção e derruba a
    // transação inteira: não há prescrição gravada, não há evento, não há
    // identidade reaproveitada.
    const prescription = Prescription.issue(
      {
        id: PrescriptionId.of(prescriptionId),
        issuedOn: PrescriptionDate.parse(command.issuedOn),
        lines,
      },
      context,
    )

    const recordedAt = isoUtc(dependencies.clock.now())
    await transaction
      .insertInto('prescriptions')
      .values({
        id: prescription.id,
        patient_id: prescription.patientId,
        prescriber_crm: command.prescriberCrm,
        prescribed_by: prescription.prescribedBy,
        issued_on: prescription.issuedOn.toString(),
        renewed_from: prescription.renewedFrom,
        saga_id: sagaId,
        dispensation_id: null,
        status: 'pending',
        recorded_at: recordedAt,
      })
      .execute()

    const contractLines: PrescriptionLineContract[] = []
    for (const [index, item] of prescription.items.entries()) {
      const request = command.lines[index]
      if (request === undefined) {
        throw new Error('the aggregate returned more items than the command carried lines')
      }
      await transaction
        .insertInto('prescription_items')
        .values({
          prescription_id: prescription.id,
          line_number: index + 1,
          medication_id: item.medicationId,
          // A CÓPIA POR VALOR que `PrescribedMedication` é no domínio: os
          // limites vão para a linha, e não são relidos do catálogo na
          // leitura. Ver a migration 005.
          active_ingredient: item.activeIngredient,
          controlled: item.isControlled,
          max_daily_dose: item.medication.maxDailyDose,
          max_duration_days: item.medication.maxDurationDays,
          dose_unit: item.dosage.unit,
          dose_amount: item.dosage.amount,
          frequency_per_day: item.dosage.frequencyPerDay,
          duration_days: item.dosage.durationDays,
          quantity: request.quantity,
          substitution_refusal_reason: item.substitutionRefusalReason?.text ?? null,
        })
        .execute()
      contractLines.push({ medicationId: item.medicationId, quantity: request.quantity })
    }

    const envelope = {
      eventId: await dependencies.eventIds.next(transaction),
      eventType: 'prescription.created' as const,
      correlationId: sagaId,
      occurredAt: recordedAt,
      payloadVersion: PAYLOAD_VERSION,
      payload: {
        prescriptionId: prescription.id,
        patientId: prescription.patientId,
        prescriberCrm: command.prescriberCrm,
        lines: contractLines,
      },
    }
    // Validado contra o contrato antes de entrar no outbox. Um payload
    // malformado descoberto no consumidor já está no broker e já não pode ser
    // desfeito; descoberto aqui, ele derruba a transação que o produziu.
    parsePrescriptionCreated(envelope)
    await appendToOutbox(transaction, envelope)

    return {
      prescriptionId: prescription.id,
      sagaId,
      status: 'pending' as const,
      eventId: envelope.eventId,
    }
  })
}
