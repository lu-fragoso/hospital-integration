// O CONTRATO GRAPHQL DO LABORATÓRIO, carregado do disco.
//
// ESQUEMA-PRIMEIRO, e isso tem uma consequência operacional que já custou uma
// rodada no plano do gRPC do repositório irmão: **o SDL é lido em runtime**,
// no boot do serviço. Quem empacota o serviço precisa copiar o diretório de
// contratos — um `Dockerfile` que copiasse só os `.ts` subiria uma imagem que
// falha ao abrir a porta 4032, e a falha apareceria no boot e não no build.
//
// A alternativa seria embutir o SDL numa cadeia de TypeScript. Ela tiraria o
// problema do empacotamento e traria outro pior: o contrato deixaria de ser um
// arquivo que um consumidor abre, e passaria a ser código. O `.proto` da
// Farmácia já respondeu a essa pergunta deste lado, e a resposta é a mesma.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Onde o SDL mora.
 *
 * `__dirname` e não `process.cwd()`: o serviço roda com o diretório de
 * trabalho em `/app` dentro do container e na raiz do repositório na máquina,
 * e um caminho relativo ao processo resolveria para dois lugares.
 */
export const LABORATORY_SDL_PATH = join(__dirname, '..', 'graphql', 'laboratory.graphql')

/**
 * O SDL como texto.
 *
 * Lançar aqui é o comportamento certo: um serviço que suba sem contrato
 * atenderia a porta e responderia erro em toda consulta, o que é pior do que
 * não subir.
 */
export function loadLaboratorySdl(): string {
  const sdl = readFileSync(LABORATORY_SDL_PATH, 'utf8')
  if (sdl.trim().length === 0) {
    throw new Error(`${LABORATORY_SDL_PATH} is empty: the laboratory has no contract to serve`)
  }
  return sdl
}

/**
 * Os estados de um exame e os espécimes, declarados aqui e no SDL.
 *
 * Duas declarações do mesmo conjunto seriam duas chances de divergir, e por
 * isso `laboratory-graphql.spec.ts` extrai os dois `enum` do TEXTO do SDL e
 * compara com estas listas. O `CHECK` da migration 013 é a terceira
 * declaração, e `laboratory.spec.ts` prova que o banco recusa um valor fora
 * dela — três lugares, um conjunto, conferido.
 */
export const EXAM_STATUSES = ['collected', 'resulted'] as const
export type ExamStatus = (typeof EXAM_STATUSES)[number]

export const SPECIMENS = ['blood', 'urine'] as const
export type Specimen = (typeof SPECIMENS)[number]

/** O caminho HTTP em que o GraphQL atende. Um só, e declarado. */
export const LABORATORY_GRAPHQL_PATH = '/graphql'

// ───────────────────────────────────────────────────────────────────────────
// AS CONSULTAS CANÔNICAS — e elas subiram do Laboratório para o CONTRATO na
// Fase 3b, por uma razão de segurança e não de arrumação.
//
// O gateway precisa autorizar uma consulta GraphQL POR RECURSO, e para isso
// ele precisa saber qual paciente a consulta alcança. Ler a variável
// `patientId` do corpo NÃO BASTA e é uma armadilha com nome: nada impede um
// cliente de mandar `exams(patientId: "PAT-0002")` com o literal dentro do
// documento e `{"patientId":"PAT-0001"}` nas variáveis. O gateway autorizaria
// um paciente e o Laboratório serviria outro.
//
// A defesa que fecha isso sem pôr um analisador de GraphQL dentro do gateway é
// a LISTA DE CONSULTAS PERMITIDAS: o gateway aceita exatamente estes dois
// documentos, por igualdade de texto, e lê a variável. Um documento fora da
// lista é recusado — inclusive um documento legítimo que alguém escreveu à
// mão. O custo está declarado: o gateway não é um endpoint GraphQL genérico, e
// publicar uma consulta nova é um ato deliberado que aparece neste arquivo.
//
// É também por isso que elas moram AQUI e não em `apps/laboratory`: quatro
// consumidores as usam — o spec do GraphQL, o spec do N+1, a demonstração e o
// gateway —, e um serviço não pode importar o outro.

/**
 * A VISÃO COMPOSTA de um exame: exame, painel, analitos, laudo e medições,
 * numa ida só. É esta a visão que a §7.1 cita; o REST precisaria de cinco.
 */
export const COMPOSED_EXAM_QUERY = `query ComposedExam($id: ID!) {
  exam(id: $id) {
    id
    patientId
    status
    requestedOn
    panel { code name specimen analytes { code name unit referenceLow referenceHigh } }
    report {
      id
      conclusion
      signedBy
      reportedOn
      measurements { value withinReferenceRange analyte { code name unit } }
    }
  }
}`

/**
 * A MESMA visão, sobre a LISTA de exames de um paciente.
 *
 * É a consulta em que o N+1 aparece — cada item resolve `panel`, `analytes`,
 * `report` e `measurements` — e é a que a matriz de conformidade compara com
 * `GET /patients/:id/exams` e com o `subscribe` do WebSocket: as três
 * perguntam pelo mesmo recurso, do mesmo paciente, pela mesma leitura.
 */
export const COMPOSED_EXAM_LIST_QUERY = `query ComposedExams($patientId: ID!) {
  exams(patientId: $patientId) {
    id
    status
    panel { code name analytes { code } }
    report { id measurements { value withinReferenceRange } }
  }
}`

/**
 * De qual variável sai o alcance de cada consulta permitida.
 *
 * `patientId` resolve direto; `id` é o identificador de um EXAME e obriga o
 * gateway a perguntar de quem ele é — a mesma chamada de posse que
 * `GET /exams/:id` paga. Ver `apps/gateway/src/ownership.ts`.
 */
export const ALLOWED_GRAPHQL_QUERIES: Readonly<
  Record<string, { readonly variable: 'patientId' | 'id'; readonly operation: string }>
> = {
  [COMPOSED_EXAM_QUERY]: { variable: 'id', operation: 'ComposedExam' },
  [COMPOSED_EXAM_LIST_QUERY]: { variable: 'patientId', operation: 'ComposedExams' },
}
