// O LADO DE LEITURA REST DO LABORATÓRIO.
//
// Ele responde a pergunta RASA — "quais exames este paciente tem, e qual deles
// já tem laudo" — e é esta a superfície que o fan-out da §7.3 consome. A
// pergunta PROFUNDA — exame, painel, analitos, laudo e medições, de uma vez —
// é do GraphQL, e é essa a divisão que a §7.1 pede.
//
// ───────────────────────────────────────────────────────────────────────────
// O LABORATÓRIO ACEITA UM IDENTIFICADOR DE PACIENTE. A FARMÁCIA NÃO.
//
// A assimetria é o achado que a terceira coluna do `benchmark/patient-history/`
// publica. Um exame é pedido PARA UM PACIENTE; uma dispensação é feita CONTRA
// UMA RECEITA, e só o Prontuário sabe quais receitas são de quem. A
// consequência: no fan-out a chamada ao Laboratório **não depende** da
// resposta do Prontuário e a chamada à Farmácia **depende**. O fan-out deixou
// de ser uma corrente e virou um grafo — três requisições, duas rodadas.
//
// AS LEITURAS PASSAM PELO MESMO REPOSITÓRIO DO GRAPHQL, de propósito. Duas
// descrições da mesma leitura são duas chances de os dois transportes
// responderem coisas diferentes sobre o mesmo recurso — a quarta falha deste
// projeto, na sua forma mais barata. A matriz de conformidade da Fase 3b vai
// rodar contra os dois, e ela só pode ser uma comparação se os dois lerem do
// mesmo lugar.
import type { Kysely } from 'kysely'
import type { LaboratoryDatabase } from './database.ts'
import { LaboratoryRepository } from './repository.ts'

export interface ExamSummary {
  readonly examId: string
  readonly patientId: string
  readonly panelCode: string
  readonly status: 'collected' | 'resulted'
  readonly requestedOn: string
  /** O laudo, quando existe. `null` enquanto o exame está `collected`. */
  readonly reportId: string | null
}

export async function examsOfPatient(
  database: Kysely<LaboratoryDatabase>,
  patientId: string,
): Promise<readonly ExamSummary[]> {
  const repository = new LaboratoryRepository(database)
  const exams = await repository.examsOfPatient(patientId)
  if (exams.length === 0) return []
  // UMA chamada para os laudos de TODOS os exames, não uma por exame. O
  // mesmo princípio do DataLoader, escrito à mão porque aqui não há resolver
  // para lotar: o N+1 não é um problema do GraphQL, é um problema de quem lê
  // uma lista e depois lê um campo de cada item.
  const reports = await repository.reportsOfExams(exams.map((exam) => exam.id))
  return exams.map((exam) => ({
    examId: exam.id,
    patientId: exam.patientId,
    panelCode: exam.panelCode,
    status: exam.status,
    requestedOn: exam.requestedOn,
    reportId: reports.get(exam.id)?.id ?? null,
  }))
}

export async function examOf(
  database: Kysely<LaboratoryDatabase>,
  examId: string,
): Promise<ExamSummary | null> {
  const repository = new LaboratoryRepository(database)
  const exams = await repository.examsById([examId])
  const exam = exams.get(examId)
  if (exam === undefined) return null
  const reports = await repository.reportsOfExams([examId])
  return {
    examId: exam.id,
    patientId: exam.patientId,
    panelCode: exam.panelCode,
    status: exam.status,
    requestedOn: exam.requestedOn,
    reportId: reports.get(examId)?.id ?? null,
  }
}

/**
 * DE QUEM É ESTE EXAME — a pergunta que o GATEWAY faz, e só ele.
 *
 * Mesma razão e mesmo custo da irmã dela no Prontuário: o gateway autoriza por
 * RECURSO, precisa saber de quem o recurso é, e não enxerga o schema
 * `laboratory` — ele conecta como `gateway_app`, que tem `USAGE` em `audit` e
 * em mais nada (migration 014). Ver `apps/gateway/src/ownership.ts` para o
 * preço e para o gatilho que o remove.
 *
 * ELA DEVOLVE O MÍNIMO: o identificador do paciente, e nada do laudo. Uma rota
 * de posse que devolvesse o exame inteiro seria a leitura acontecendo ANTES da
 * autorização.
 */
export async function ownerOfExam(
  database: Kysely<LaboratoryDatabase>,
  examId: string,
): Promise<string | null> {
  const row = await database
    .selectFrom('exams')
    .select('patient_id')
    .where('id', '=', examId)
    .executeTakeFirst()
  return row?.patient_id ?? null
}
