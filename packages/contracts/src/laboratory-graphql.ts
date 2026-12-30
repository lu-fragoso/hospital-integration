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
