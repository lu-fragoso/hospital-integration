// OS RESOLVERS DA VISÃO COMPOSTA.
//
// Cada campo aninhado é resolvido por um DataLoader — nenhum deles vai ao
// banco por conta própria. É isso que torna "listar N exames com o painel e o
// laudo" duas idas ao banco em vez de 1 + 3N, e é a medição do repositório
// irmão que mandou escrevê-lo assim desde o primeiro commit (ver
// `loaders.ts`).
//
// OS TIPOS DAS LINHAS SÃO OS DO REPOSITÓRIO, e os nomes de campo do SDL
// coincidem com eles de propósito: onde o nome coincide, o resolver padrão do
// GraphQL resolve, e não há código nenhum para manter. Os resolvers abaixo são
// só os que fazem alguma coisa.
import { ContractViolation } from '@hospital/contracts'
import type { LaboratoryLoaders } from './loaders.ts'
import type {
  AnalyteRow,
  ExamRow,
  LaboratoryRepository,
  MeasurementRow,
  PanelRow,
  ReportRow,
} from './repository.ts'

export interface LaboratoryGraphQLContext {
  readonly repository: LaboratoryRepository
  readonly loaders: LaboratoryLoaders
}

/**
 * Compara dois decimais SEM passar por ponto flutuante.
 *
 * `numeric` do Postgres é decimal exato e sai do driver como texto, por
 * decisão de `packages/persistence/src/type-parsers.ts`. Converter para
 * `Number` aqui só para comparar reintroduziria o binário no único lugar do
 * sistema em que o número é resultado clínico — e `0.1 + 0.2` é o exemplo
 * clássico de por que isso não é preciosismo. A escala é levada a um inteiro
 * comum e a comparação é de `bigint`.
 */
export function compareDecimal(one: string, other: string): number {
  const left = toScaledInteger(one)
  const right = toScaledInteger(other)
  const scale = Math.max(left.scale, right.scale)
  const leftValue = left.value * 10n ** BigInt(scale - left.scale)
  const rightValue = right.value * 10n ** BigInt(scale - right.scale)
  if (leftValue < rightValue) return -1
  if (leftValue > rightValue) return 1
  return 0
}

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/

export function toScaledInteger(text: string): { readonly value: bigint; readonly scale: number } {
  const match = DECIMAL.exec(text.trim())
  if (match === null) {
    throw new ContractViolation(`"${text}" is not a decimal number`)
  }
  const sign = match[1] === '-' ? -1n : 1n
  const whole = match[2] ?? '0'
  const fraction = match[3] ?? ''
  return { value: sign * BigInt(`${whole}${fraction}`), scale: fraction.length }
}

export function isWithinReferenceRange(value: string, analyte: AnalyteRow): boolean {
  return (
    compareDecimal(value, analyte.referenceLow) >= 0 &&
    compareDecimal(value, analyte.referenceHigh) <= 0
  )
}

/**
 * Um campo não-nulo do SDL que o banco não conseguiu preencher é um DEFEITO, e
 * ele é lançado em vez de devolvido como `null`.
 *
 * `Exam.panel` e `Measurement.analyte` têm chave estrangeira: não existe linha
 * que os deixe vazios. Se um deles vier vazio, o esquema e o banco
 * discordaram, e devolver `null` num campo `!` faria o GraphQL anular o pai em
 * silêncio — o cliente receberia uma lista menor sem nenhum erro.
 */
function required<T>(value: T | null, what: string): T {
  if (value === null) {
    throw new Error(
      `${what} is missing, and the schema says it cannot be. The database and the contract ` +
        'disagree; nothing is served rather than serving a shorter answer.',
    )
  }
  return value
}

export const laboratoryResolvers = {
  Query: {
    exam: async (
      _parent: unknown,
      args: { readonly id: string },
      context: LaboratoryGraphQLContext,
    ): Promise<ExamRow | null> => {
      const found = await context.repository.examsById([args.id])
      // `null` AQUI VOLTA COM HTTP 200. É o comportamento do GraphQL e é a
      // armadilha que o repositório irmão encontrou: um cliente que confira
      // só o status mede um caminho de erro achando que mediu o caminho bom.
      // Ver `client.ts` para o cliente que recusa isso.
      return found.get(args.id) ?? null
    },
    exams: async (
      _parent: unknown,
      args: { readonly patientId: string },
      context: LaboratoryGraphQLContext,
    ): Promise<readonly ExamRow[]> => context.repository.examsOfPatient(args.patientId),
  },

  Exam: {
    panel: async (
      exam: ExamRow,
      _args: unknown,
      context: LaboratoryGraphQLContext,
    ): Promise<PanelRow> =>
      required(await context.loaders.panel.load(exam.panelCode), `panel ${exam.panelCode}`),
    report: async (
      exam: ExamRow,
      _args: unknown,
      context: LaboratoryGraphQLContext,
    ): Promise<ReportRow | null> => context.loaders.reportOfExam.load(exam.id),
  },

  Panel: {
    analytes: async (
      panel: PanelRow,
      _args: unknown,
      context: LaboratoryGraphQLContext,
    ): Promise<readonly AnalyteRow[]> => context.loaders.analytesOfPanel.load(panel.code),
  },

  Report: {
    measurements: async (
      report: ReportRow,
      _args: unknown,
      context: LaboratoryGraphQLContext,
    ): Promise<readonly MeasurementRow[]> => context.loaders.measurementsOfReport.load(report.id),
  },

  Measurement: {
    analyte: async (
      measurement: MeasurementRow,
      _args: unknown,
      context: LaboratoryGraphQLContext,
    ): Promise<AnalyteRow> =>
      required(
        await context.loaders.analyte.load(measurement.analyteCode),
        `analyte ${measurement.analyteCode}`,
      ),
    withinReferenceRange: async (
      measurement: MeasurementRow,
      _args: unknown,
      context: LaboratoryGraphQLContext,
    ): Promise<boolean> =>
      isWithinReferenceRange(
        measurement.value,
        required(
          await context.loaders.analyte.load(measurement.analyteCode),
          `analyte ${measurement.analyteCode}`,
        ),
      ),
  },
}
