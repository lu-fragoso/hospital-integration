// Conexão por role, e a asserção que impede o teste de passar pelo motivo errado.
//
// A ARMADILHA QUE ESTE ARQUIVO EXISTE PARA FECHAR. Um teste de isolamento de
// role que só verifica "o `SELECT` em `pharmacy` deu erro de permissão" passa
// verde em dois mundos diferentes: naquele em que a conexão é `ehr_app` e o
// banco negou, e naquele em que a conexão caiu para o superusuário e o erro
// veio de outra coisa qualquer. São o mesmo verde com significados opostos.
//
// Por isso TODA conexão deste pacote passa por `assertConnectedAs`, que
// confere três coisas e não uma:
//
//   1. `current_user` é o role esperado — não "algum role";
//   2. `session_user` é o MESMO. Um `SET ROLE` deixaria `current_user` certo
//      com a sessão autenticada como outra coisa, e os privilégios efetivos
//      seriam os da sessão em alguns caminhos;
//   3. `rolsuper` é falso para todo role que não seja o admin. Superusuário
//      ignora TODA checagem de privilégio, e um teste de permissão rodando
//      como superusuário não tem como ficar vermelho.
//
// O controle negativo está em `role-isolation.spec.ts`: a mesma função,
// chamada com a conexão de admin e esperando `ehr_app`, TEM de lançar. Sem
// isso a asserção seria uma afirmação sobre si mesma.
import { Client } from 'pg'
import { configurePostgresTypeParsers } from './type-parsers.ts'
import {
  ADMIN_ROLE,
  ADMIN_USER_VARIABLE,
  DATABASE_VARIABLE,
  type MigrationRole,
  passwordVariableFor,
} from './roles.ts'

export interface PostgresEndpoint {
  readonly host: string
  readonly port: number
  readonly database: string
}

export type Environment = Readonly<Record<string, string | undefined>>

export class MissingConfiguration extends Error {
  constructor(variable: string) {
    super(
      `${variable} is not set. The database connection is configured by environment only — ` +
        'there is no default password in this repository, and a fallback here would be a ' +
        'credential in version control.',
    )
    this.name = 'MissingConfiguration'
  }
}

export class WrongConnectedRole extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WrongConnectedRole'
  }
}

function required(environment: Environment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new MissingConfiguration(variable)
  }
  return value
}

export function endpointFromEnvironment(environment: Environment): PostgresEndpoint {
  const port = Number.parseInt(required(environment, 'POSTGRES_PORT'), 10)
  if (!Number.isInteger(port) || port <= 0) {
    throw new MissingConfiguration('POSTGRES_PORT')
  }
  return {
    host: required(environment, 'POSTGRES_HOST'),
    port,
    database: required(environment, DATABASE_VARIABLE),
  }
}

/**
 * O nome de login de um role. Só o `admin` é indireto, porque a imagem oficial
 * do Postgres nomeia o superusuário pelo ambiente.
 */
export function loginNameOf(role: MigrationRole, environment: Environment): string {
  return role === ADMIN_ROLE ? required(environment, ADMIN_USER_VARIABLE) : role
}

export interface ConnectedIdentity {
  readonly currentUser: string
  readonly sessionUser: string
  readonly isSuperuser: boolean
}

/**
 * A consulta de identidade, como TEXTO e num lugar só.
 *
 * Ela saiu de dentro de `readConnectedIdentity` na Fase 1, quando o pool do
 * Kysely (`database.ts`) passou a precisar executar exatamente esta consulta
 * sobre um executor que não é um `pg.Client`. Duas cópias do mesmo SQL em dois
 * arquivos é como um lado passa a conferir `session_user` e o outro deixa de
 * conferir.
 */
export const IDENTITY_QUERY =
  'SELECT current_user AS current_user, ' +
  'session_user AS session_user, ' +
  '(SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_superuser'

/** A forma da linha que `IDENTITY_QUERY` devolve, para os dois executores. */
export interface IdentityRow {
  readonly current_user: string
  readonly session_user: string
  readonly is_superuser: boolean
}

export function identityFrom(row: IdentityRow | undefined): ConnectedIdentity {
  if (row === undefined) {
    throw new WrongConnectedRole('the identity query returned no row')
  }
  return {
    currentUser: row.current_user,
    sessionUser: row.session_user,
    isSuperuser: row.is_superuser,
  }
}

export async function readConnectedIdentity(client: Client): Promise<ConnectedIdentity> {
  const result = await client.query<IdentityRow>(IDENTITY_QUERY)
  return identityFrom(result.rows[0])
}

/**
 * AS TRÊS REGRAS, numa função só e sem banco nenhum.
 *
 * Elas estavam dentro de `assertConnectedAs` e saíram daqui quando o pool do
 * Kysely passou a precisar das MESMAS três sobre um executor diferente. Duas
 * implementações da mesma regra é como uma delas deixa de conferir `rolsuper`,
 * e um teste de permissão rodando como superusuário nunca fica vermelho — o
 * pior verde deste repositório.
 *
 * `where` entra na mensagem porque "a conexão única veio errada" e "a terceira
 * conexão do pool veio errada" são sintomas diferentes do mesmo defeito.
 */
export function checkIdentity(
  identity: ConnectedIdentity,
  role: MigrationRole,
  expectedLoginName: string,
  where: string,
): ConnectedIdentity {
  if (identity.currentUser !== expectedLoginName) {
    throw new WrongConnectedRole(
      `expected to be connected as "${expectedLoginName}" (role ${role}) ` +
        `but current_user is "${identity.currentUser}" on ${where}. A permission test running as ` +
        'the wrong role cannot fail, which makes it worse than no test.',
    )
  }
  if (identity.sessionUser !== identity.currentUser) {
    throw new WrongConnectedRole(
      `session_user "${identity.sessionUser}" differs from current_user ` +
        `"${identity.currentUser}" on ${where}: the session is authenticated as someone else and ` +
        'SET ROLE is in play. Effective privileges would not be the ones under test.',
    )
  }
  if (role !== ADMIN_ROLE && identity.isSuperuser) {
    throw new WrongConnectedRole(
      `"${identity.currentUser}" is a superuser. Superusers bypass every privilege check, so a ` +
        'denial test connected as one can never go red.',
    )
  }
  return identity
}

/**
 * Confere a identidade da conexão e devolve o que encontrou, para que um teste
 * possa asserir sobre ela em vez de confiar na ausência de exceção.
 *
 * `expectedLoginName` é separado de `role` porque o admin pode se chamar
 * qualquer coisa; para os demais, o nome do role É o nome de login.
 */
export async function assertConnectedAs(
  client: Client,
  role: MigrationRole,
  expectedLoginName: string,
): Promise<ConnectedIdentity> {
  return checkIdentity(
    await readConnectedIdentity(client),
    role,
    expectedLoginName,
    'a single connection',
  )
}

/**
 * Abre uma conexão como o role pedido e NÃO a devolve antes de conferir quem
 * ela é. Todo caminho deste repositório que fala com o Postgres passa por aqui.
 */
export async function connectAs(role: MigrationRole, environment: Environment): Promise<Client> {
  configurePostgresTypeParsers()
  const endpoint = endpointFromEnvironment(environment)
  const user = loginNameOf(role, environment)
  const client = new Client({
    host: endpoint.host,
    port: endpoint.port,
    database: endpoint.database,
    user,
    password: required(environment, passwordVariableFor(role)),
    // Sem SSL: o Postgres deste repositório vive na rede do compose e nunca é
    // exposto fora dela em perfil padrão. TLS entre processos é assunto da
    // Fase 3 e está declarado como não construído até lá.
    ssl: false,
  })
  await client.connect()
  try {
    await assertConnectedAs(client, role, user)
  } catch (error) {
    await client.end()
    throw error
  }
  return client
}
