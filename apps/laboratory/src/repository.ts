// O REPOSITÓRIO DO LABORATÓRIO — e a razão de ele contar as próprias chamadas.
//
// Toda leitura deste serviço passa por aqui, e **toda função aceita uma LISTA
// de chaves**, nunca uma chave só. Isso não é generalidade preventiva: é a
// precondição do DataLoader. Um repositório cujas funções recebem uma chave
// não tem como ser lotado, e um loader por cima dele acabaria chamando-o N
// vezes com uma chave cada — que é exatamente o N+1 que ele deveria eliminar.
//
// ───────────────────────────────────────────────────────────────────────────
// `calls` É UM CONTADOR, E ELE EXISTE PARA UM TESTE.
//
// O repositório irmão mediu o custo do GraphQL: **51 chamadas de repositório
// para listar 50 exames, 2 com um loader por requisição**
// (`api-styles-lab@c1ec26b benchmark/roundtrips/results.json`, caminho
// `repositoryCalls.listWithNestedPatient.graphqlWithoutLoader.total`; a
// citação mecanizada está em `docs/traceability.json` sob
// `transport.exam-composed-view.graphql`). Este serviço NASCE COM DATALOADER
// por causa daquela medição — e `graphql.spec.ts` prova aqui que o loader
// está de fato lotando, ligando e desligando o loader sobre a MESMA consulta e
// comparando este contador.
//
// O número publicado em prosa continua sendo o do irmão. O contador daqui não
// vai para artefato versionado nenhum: ele é um guarda, e um guarda que
// publicasse número competiria com a medição que ele existe para honrar.
import type { Kysely } from 'kysely'
import type { LaboratoryDatabase } from './database.ts'

export interface ExamRow {
  readonly id: string
  readonly patientId: string
  readonly panelCode: string
  readonly status: 'collected' | 'resulted'
  readonly requestedOn: string
}

export interface PanelRow {
  readonly code: string
  readonly name: string
  readonly specimen: 'blood' | 'urine'
}

export interface AnalyteRow {
  readonly code: string
  readonly panelCode: string
  readonly name: string
  readonly unit: string
  readonly referenceLow: string
  readonly referenceHigh: string
  readonly position: number
}

export interface ReportRow {
  readonly id: string
  readonly examId: string
  readonly conclusion: string
  readonly signedBy: string
  readonly reportedOn: string
}

export interface MeasurementRow {
  readonly reportId: string
  readonly analyteCode: string
  readonly value: string
}

/**
 * Agrupa linhas por uma chave, preservando a ordem em que elas chegaram.
 *
 * A ordem vem do `ORDER BY` da consulta, e isso importa: o GraphQL devolve
 * listas e o benchmark conta bytes. Uma ordem que mudasse entre execuções
 * faria o artefato versionado oscilar.
 */
function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): ReadonlyMap<string, T[]> {
  const grouped = new Map<string, T[]>()
  for (const row of rows) {
    const key = keyOf(row)
    const bucket = grouped.get(key)
    if (bucket === undefined) grouped.set(key, [row])
    else bucket.push(row)
  }
  return grouped
}

export class LaboratoryRepository {
  /** Quantas idas ao banco este repositório fez. Ver o comentário do topo. */
  private roundTrips = 0

  constructor(private readonly database: Kysely<LaboratoryDatabase>) {}

  get calls(): number {
    return this.roundTrips
  }

  /**
   * Os exames de um paciente, em ordem de identificador.
   *
   * `ORDER BY` EXPLÍCITO, como em toda leitura deste repositório: sem ele o
   * Postgres pode devolver as linhas em ordens diferentes entre duas
   * execuções, e o `results.json` do benchmark — guardado com
   * `git diff --exit-code` no CI — deixaria de regenerar idêntico.
   */
  async examsOfPatient(patientId: string): Promise<readonly ExamRow[]> {
    this.roundTrips += 1
    const rows = await this.database
      .selectFrom('exams')
      .select(['id', 'patient_id', 'panel_code', 'status', 'requested_on'])
      .where('patient_id', '=', patientId)
      .orderBy('exams.id')
      .execute()
    return rows.map(toExam)
  }

  async examsById(examIds: readonly string[]): Promise<ReadonlyMap<string, ExamRow>> {
    if (examIds.length === 0) return new Map()
    this.roundTrips += 1
    const rows = await this.database
      .selectFrom('exams')
      .select(['id', 'patient_id', 'panel_code', 'status', 'requested_on'])
      .where('id', 'in', [...examIds])
      .orderBy('exams.id')
      .execute()
    return new Map(rows.map((row) => [row.id, toExam(row)]))
  }

  async panelsByCode(codes: readonly string[]): Promise<ReadonlyMap<string, PanelRow>> {
    if (codes.length === 0) return new Map()
    this.roundTrips += 1
    const rows = await this.database
      .selectFrom('panels')
      .select(['code', 'name', 'specimen'])
      .where('code', 'in', [...codes])
      .orderBy('panels.code')
      .execute()
    return new Map(
      rows.map((row) => [row.code, { code: row.code, name: row.name, specimen: row.specimen }]),
    )
  }

  /** Os analitos de cada painel, já na ordem em que aparecem no laudo. */
  async analytesOfPanels(codes: readonly string[]): Promise<ReadonlyMap<string, AnalyteRow[]>> {
    if (codes.length === 0) return new Map()
    this.roundTrips += 1
    const rows = await this.database
      .selectFrom('analytes')
      .select([
        'code',
        'panel_code',
        'name',
        'unit',
        'reference_low',
        'reference_high',
        'position',
      ])
      .where('panel_code', 'in', [...codes])
      .orderBy('analytes.panel_code')
      .orderBy('analytes.position')
      .execute()
    return groupBy(rows.map(toAnalyte), (row) => row.panelCode)
  }

  async analytesByCode(codes: readonly string[]): Promise<ReadonlyMap<string, AnalyteRow>> {
    if (codes.length === 0) return new Map()
    this.roundTrips += 1
    const rows = await this.database
      .selectFrom('analytes')
      .select([
        'code',
        'panel_code',
        'name',
        'unit',
        'reference_low',
        'reference_high',
        'position',
      ])
      .where('code', 'in', [...codes])
      .orderBy('analytes.code')
      .execute()
    return new Map(rows.map((row) => [row.code, toAnalyte(row)]))
  }

  /** O laudo de cada exame. Exame sem laudo simplesmente não aparece no mapa. */
  async reportsOfExams(examIds: readonly string[]): Promise<ReadonlyMap<string, ReportRow>> {
    if (examIds.length === 0) return new Map()
    this.roundTrips += 1
    const rows = await this.database
      .selectFrom('reports')
      .select(['id', 'exam_id', 'conclusion', 'signed_by', 'reported_on'])
      .where('exam_id', 'in', [...examIds])
      .orderBy('reports.exam_id')
      .execute()
    return new Map(rows.map((row) => [row.exam_id, toReport(row)]))
  }

  async measurementsOfReports(
    reportIds: readonly string[],
  ): Promise<ReadonlyMap<string, MeasurementRow[]>> {
    if (reportIds.length === 0) return new Map()
    this.roundTrips += 1
    const rows = await this.database
      .selectFrom('measurements')
      .innerJoin('analytes', 'analytes.code', 'measurements.analyte_code')
      .select([
        'measurements.report_id',
        'measurements.analyte_code',
        'measurements.value',
      ])
      .where('measurements.report_id', 'in', [...reportIds])
      // O `JOIN` com `analytes` existe SÓ para ordenar: a ordem de um laudo é
      // a ordem dos analitos do painel, e ela é dado do catálogo. Ordenar por
      // `analyte_code` daria uma ordem alfabética que não é a do laudo.
      //
      // `ORDER BY` QUALIFICADO, pela lição que a Fase 1 pagou: o Postgres
      // resolve `ORDER BY` contra os APELIDOS DE SAÍDA antes de resolver
      // contra as colunas, e um apelido com o mesmo nome sequestraria a
      // ordenação em silêncio.
      .orderBy('measurements.report_id')
      .orderBy('analytes.position')
      .execute()
    return groupBy(
      rows.map((row) => ({
        reportId: row.report_id,
        analyteCode: row.analyte_code,
        value: row.value,
      })),
      (row) => row.reportId,
    )
  }
}

function toExam(row: {
  id: string
  patient_id: string
  panel_code: string
  status: 'collected' | 'resulted'
  requested_on: string
}): ExamRow {
  return {
    id: row.id,
    patientId: row.patient_id,
    panelCode: row.panel_code,
    status: row.status,
    requestedOn: row.requested_on,
  }
}

function toAnalyte(row: {
  code: string
  panel_code: string
  name: string
  unit: string
  reference_low: string
  reference_high: string
  position: number
}): AnalyteRow {
  return {
    code: row.code,
    panelCode: row.panel_code,
    name: row.name,
    unit: row.unit,
    referenceLow: row.reference_low,
    referenceHigh: row.reference_high,
    position: row.position,
  }
}

function toReport(row: {
  id: string
  exam_id: string
  conclusion: string
  signed_by: string
  reported_on: string
}): ReportRow {
  return {
    id: row.id,
    examId: row.exam_id,
    conclusion: row.conclusion,
    signedBy: row.signed_by,
    reportedOn: row.reported_on,
  }
}
