// OS DATALOADERS — e eles são **por requisição**, não por processo.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE O SERVIÇO NASCE COM ELES.
//
// Não por cautela genérica. O repositório irmão MEDIU o custo: listar 50
// exames com o paciente aninhado custou `51` chamadas de repositório sem
// loader e `2` com um loader por requisição
// (`api-styles-lab@c1ec26b benchmark/roundtrips/results.json`, caminho
// `repositoryCalls.listWithNestedPatient.graphqlWithoutLoader.total`). A
// citação é mecanizada em `docs/traceability.json`, decisão
// `transport.exam-composed-view.graphql`, e viaja com as duas ressalvas que a
// medição publicou.
//
// O N+1 não é defeito do GraphQL: é a consequência de o cliente escolher a
// forma da resposta. Um campo aninhado numa lista de N itens é resolvido N
// vezes, e cada resolução é uma ida ao banco a não ser que alguém as lote. O
// DataLoader é esse alguém, e ele acumula as chaves de um tick do event loop
// numa chamada só.
//
// ───────────────────────────────────────────────────────────────────────────
// POR REQUISIÇÃO, E A ALTERNATIVA É UM BUG.
//
// Um loader por processo seria um CACHE global: o laudo emitido por
// `POST /exams/:id/report` continuaria invisível para toda consulta seguinte,
// porque o loader já teria memorizado "este exame não tem laudo". A vida do
// loader é a vida da requisição — é o que o `context` do Apollo constrói por
// chamada, e é a razão de esta função existir em vez de um objeto no módulo.
import DataLoader from 'dataloader'
import type {
  AnalyteRow,
  LaboratoryRepository,
  MeasurementRow,
  PanelRow,
  ReportRow,
} from './repository.ts'

export interface LaboratoryLoaders {
  readonly panel: DataLoader<string, PanelRow | null>
  readonly analytesOfPanel: DataLoader<string, readonly AnalyteRow[]>
  readonly analyte: DataLoader<string, AnalyteRow | null>
  readonly reportOfExam: DataLoader<string, ReportRow | null>
  readonly measurementsOfReport: DataLoader<string, readonly MeasurementRow[]>
}

export interface LoaderOptions {
  /**
   * Ligar ou desligar os loaders.
   *
   * O ÚNICO chamador que passa `false` é o spec que mede o N+1. Com eles
   * desligados o caminho que roda é o MESMO — mesmos resolvers, mesmo
   * repositório, mesmo banco —, e é assim que a diferença medida é a dos
   * loaders e não a de dois códigos diferentes. A raiz de composição do
   * serviço nunca passa este campo.
   *
   * DESLIGAR SÃO **DUAS** COISAS, E ESSE DETALHE CUSTARIA A MEDIÇÃO INTEIRA.
   * Um DataLoader faz lote E memória por requisição. Desligando só
   * `batch`, a memória continua ligada e `load` da MESMA chave não vai ao
   * banco de novo — o painel, que se repete entre exames, seria carregado uma
   * vez e o "sem loader" apareceria mais barato do que é. "Sem loader" é sem
   * os dois.
   */
  readonly enabled?: boolean
}

export function createLoaders(
  repository: LaboratoryRepository,
  options: LoaderOptions = {},
): LaboratoryLoaders {
  const enabled = options.enabled ?? true
  // `cache` junto com `batch`: ver `LoaderOptions`.
  const settings = { batch: enabled, cache: enabled }
  return {
    panel: new DataLoader<string, PanelRow | null>(async (codes) => {
      const found = await repository.panelsByCode(codes)
      // A ORDEM DA RESPOSTA É A ORDEM DAS CHAVES, e isso é contrato do
      // DataLoader: ele devolve a i-ésima entrada para a i-ésima chave. Uma
      // implementação que devolvesse "as linhas que o banco trouxe" casaria
      // valor com chave errada no primeiro painel ausente.
      return codes.map((code) => found.get(code) ?? null)
    }, settings),
    analytesOfPanel: new DataLoader<string, readonly AnalyteRow[]>(async (codes) => {
      const found = await repository.analytesOfPanels(codes)
      return codes.map((code) => found.get(code) ?? [])
    }, settings),
    analyte: new DataLoader<string, AnalyteRow | null>(async (codes) => {
      const found = await repository.analytesByCode(codes)
      return codes.map((code) => found.get(code) ?? null)
    }, settings),
    reportOfExam: new DataLoader<string, ReportRow | null>(async (examIds) => {
      const found = await repository.reportsOfExams(examIds)
      return examIds.map((examId) => found.get(examId) ?? null)
    }, settings),
    measurementsOfReport: new DataLoader<string, readonly MeasurementRow[]>(async (reportIds) => {
      const found = await repository.measurementsOfReports(reportIds)
      return reportIds.map((reportId) => found.get(reportId) ?? [])
    }, settings),
  }
}
