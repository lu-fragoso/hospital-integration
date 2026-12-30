// O OUTRO COMANDO DO LABORATÓRIO: pedir um exame.
//
// Ele existe porque "exames e laudos" sem um caminho para o exame nascer é
// metade do serviço — a outra metade estaria no seed, e um serviço cujo único
// dado é o seed não é um serviço, é uma fixture com porta. É também o que
// torna `scripts/demo-laboratory.ts` repetível: cada execução pede um exame
// novo em vez de tentar emitir duas vezes o mesmo laudo.
//
// O IDENTIFICADOR VEM DA SEQUÊNCIA `laboratory.exam_number`, no formato
// `EXM-00001` que o repositório irmão já usava. Nunca de sorteio: o
// `results.json` do benchmark é versionado e guardado com
// `git diff --exit-code`.
//
// `requested_on` É DIA DE CALENDÁRIO E VEM DE QUEM PEDE. É fato clínico, como
// `issued_on` da prescrição; `recorded_at` é carimbo de sistema e vem do
// `Clock` injetado. Nenhuma coluna de domínio tem `DEFAULT now()`.
import type { Kysely, Transaction } from 'kysely'
import { isoUtc, type Clock, type IdFactory } from '@hospital/messaging'
import { ContractViolation } from '@hospital/contracts'
import type { LaboratoryDatabase } from './database.ts'

export interface RequestExamCommand {
  readonly patientId: string
  readonly panelCode: string
  /** Dia de calendário, `YYYY-MM-DD`. */
  readonly requestedOn: string
}

export interface RequestExamOutcome {
  readonly examId: string
  readonly patientId: string
  readonly panelCode: string
  readonly status: 'collected'
  readonly requestedOn: string
}

export interface ExamRequestDependencies {
  readonly database: Kysely<LaboratoryDatabase>
  readonly clock: Clock
  readonly examIds: IdFactory
}

/** O painel pedido não existe no catálogo. */
export class UnknownPanel extends Error {
  constructor(readonly panelCode: string) {
    super(`${panelCode} is not a panel of this laboratory`)
    this.name = 'UnknownPanel'
  }
}

const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/

export async function requestExam(
  dependencies: ExamRequestDependencies,
  command: RequestExamCommand,
): Promise<RequestExamOutcome> {
  if (!CALENDAR_DAY.test(command.requestedOn)) {
    throw new ContractViolation(`requestedOn must be a calendar day and is "${command.requestedOn}"`)
  }
  return dependencies.database.transaction().execute(async (transaction) => {
    await assertPanelExists(transaction, command.panelCode)
    const examId = await dependencies.examIds.next(transaction)
    await transaction
      .insertInto('exams')
      .values({
        id: examId,
        patient_id: command.patientId,
        panel_code: command.panelCode,
        status: 'collected',
        requested_on: command.requestedOn,
        recorded_at: isoUtc(dependencies.clock.now()),
      })
      .execute()
    return {
      examId,
      patientId: command.patientId,
      panelCode: command.panelCode,
      status: 'collected' as const,
      requestedOn: command.requestedOn,
    }
  })
}

/**
 * A chave estrangeira já recusaria. A checagem existe antes dela para que a
 * recusa chegue a quem chamou com NOME — `UnknownPanel` vira 404, e uma
 * violação de restrição viraria 500. O banco continua sendo a última palavra;
 * esta linha é sobre a mensagem, não sobre a garantia.
 */
async function assertPanelExists(
  transaction: Transaction<LaboratoryDatabase>,
  panelCode: string,
): Promise<void> {
  const panel = await transaction
    .selectFrom('panels')
    .select(['code'])
    .where('code', '=', panelCode)
    .executeTakeFirst()
  if (panel === undefined) throw new UnknownPanel(panelCode)
}
