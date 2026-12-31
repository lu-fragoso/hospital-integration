// O ACESSO TIPADO, e a garantia de identidade que viaja junto com ele.
//
// A decisão D2 do plano é "migrations SQL escritas à mão + Kysely para
// consulta tipada, não ORM". As migrations são do `runner.ts`; isto é a outra
// metade.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE ESTE ARQUIVO IMPEDE, e é a mesma armadilha de `connection.ts` num
// lugar novo. `connectAs` abre UMA conexão e confere quem ela é antes de
// devolvê-la. Um POOL abre N conexões, ao longo do tempo, sob demanda — e uma
// conferência feita só na primeira não diz nada sobre a décima. Um serviço que
// conectasse como `ehr_app` na subida e como outra coisa depois teria todos os
// seus testes de permissão verdes e a fronteira aberta em produção.
//
// Por isso a asserção fica em `onCreateConnection`, que o Kysely chama para
// CADA conexão nova do pool, e é AGUARDADA: uma identidade errada rejeita a
// conexão em vez de registrá-la num log.
//
// ───────────────────────────────────────────────────────────────────────────
// NOMES NÃO QUALIFICADOS, DE PROPÓSITO. As interfaces de banco dos serviços
// nomeiam `prescriptions`, `outbox`, `inbox` — sem schema. Quem resolve o
// schema é o `search_path` por role que a migration 000 fixou
// (`ALTER ROLE ehr_app SET search_path = ehr, public`).
//
// Isso não é economia de digitação: é o que permite a `packages/messaging`
// escrever no outbox dos DOIS serviços com o mesmo SQL, sem saber em qual
// schema está, e é o que faz uma consulta esquecida cair no schema do próprio
// serviço em vez de atravessar a fronteira. Um nome qualificado continua
// válido e é usado onde a travessia é o ASSUNTO — `scripts/denied-join.ts` é
// o caso, e lá a qualificação é o ponto.
import { CompiledQuery, Kysely, PostgresDialect, type DatabaseConnection } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import { type MigrationRole, passwordVariableFor } from './roles.ts'
import { configurePostgresTypeParsers } from './type-parsers.ts'
import {
  IDENTITY_QUERY,
  MissingConfiguration,
  checkIdentity,
  endpointFromEnvironment,
  identityFrom,
  loginNameOf,
  type ConnectedIdentity,
  type Environment,
  type IdentityRow,
} from './connection.ts'

/**
 * A mesma conferência de `assertConnectedAs`, sobre uma conexão do pool.
 *
 * Nada aqui reimplementa regra: a consulta é `IDENTITY_QUERY` e as três
 * verificações são `checkIdentity`, as duas vindas de `connection.ts`. O que
 * muda é só o executor — um `pg.Client` lá, uma `DatabaseConnection` do Kysely
 * aqui.
 */
export async function assertPooledConnectionIs(
  connection: DatabaseConnection,
  role: MigrationRole,
  expectedLoginName: string,
): Promise<ConnectedIdentity> {
  const result = await connection.executeQuery<IdentityRow>(CompiledQuery.raw(IDENTITY_QUERY))
  return checkIdentity(
    identityFrom(result.rows[0]),
    role,
    expectedLoginName,
    'a pooled connection',
  )
}

function required(environment: Environment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new MissingConfiguration(variable)
  }
  return value
}

export interface PoolOptions {
  /**
   * Quantas conexões o pool pode abrir. Explícito e pequeno: o Postgres deste
   * repositório é um só container e três serviços vão dividi-lo. Um default
   * grande esconderia a contenção até ela virar erro de conexão.
   */
  readonly maximumConnections?: number
}

export function poolAs(
  role: MigrationRole,
  environment: Environment,
  options: PoolOptions = {},
): Pool {
  configurePostgresTypeParsers()
  const endpoint = endpointFromEnvironment(environment)
  return new Pool({
    host: endpoint.host,
    port: endpoint.port,
    database: endpoint.database,
    user: loginNameOf(role, environment),
    password: required(environment, passwordVariableFor(role)),
    max: options.maximumConnections ?? 4,
    // Ver `connection.ts`: o banco vive na rede do compose e TLS entre
    // processos é assunto da Fase 3, declarado como não construído até lá.
    ssl: false,
  })
}

/**
 * O QUE OBSERVAR NUMA CONEXÃO TIPADA.
 *
 * `onQuery` é chamado pelo PRÓPRIO Kysely a cada consulta executada, e existe
 * por um motivo que a Fase 4 trouxe: o modelo de leitura alega responder o
 * histórico completo de um paciente por UMA leitura, e esse número precisa ser
 * CONTADO em vez de afirmado. Contá-lo no código da consulta contaria o que o
 * autor acha que aconteceu; contá-lo aqui conta o que o driver executou.
 *
 * NÃO É LOG. Não há escrita em arquivo, não há nível, não há formatação: é um
 * contador, e quem decide o que fazer com ele é quem o passa. Um logger de
 * verdade aqui seria infraestrutura sem consumidor.
 */
export interface DatabaseObservers {
  readonly onQuery?: (sql: string) => void
}

/**
 * O handle tipado. `DB` é declarado pelo SERVIÇO, não aqui: cada um conhece as
 * suas tabelas e nenhum conhece as do outro — que é a mesma fronteira do banco
 * repetida no tipo.
 */
export function databaseFor<DB>(
  role: MigrationRole,
  pool: Pool,
  environment: Environment,
  observers: DatabaseObservers = {},
): Kysely<DB> {
  const expectedLoginName = loginNameOf(role, environment)

  // ───────────────────────────────────────────────────────────────────────
  // O CLIENTE QUE ACABOU DE CONECTAR, guardado para o caminho de FALHA.
  //
  // O driver do Kysely chama `onCreateConnection` DEPOIS de tirar o cliente do
  // pool e NÃO o devolve quando o gancho lança — é o que o código dele faz, e
  // a consequência é concreta: cada identidade recusada consumiria uma vaga do
  // pool para sempre, e um `pool.end()` posterior ficaria pendurado esperando
  // um cliente que nunca volta. Isto apareceu escrevendo a falha construída de
  // `database.spec.ts`, que travava em vez de ficar vermelha.
  //
  // `release(error)` com um erro truthy faz o `pg` DESCARTAR o cliente em vez
  // de reaproveitá-lo, que é o certo: uma conexão cuja identidade não confere
  // não deve voltar para o pool.
  let lastConnected: PoolClient | undefined
  pool.on('connect', (client) => {
    lastConnected = client
  })

  return new Kysely<DB>({
    ...(observers.onQuery === undefined
      ? {}
      : {
          log: (event): void => {
            if (event.level === 'query') observers.onQuery?.(event.query.sql)
          },
        }),
    dialect: new PostgresDialect({
      pool,
      onCreateConnection: async (connection) => {
        try {
          await assertPooledConnectionIs(connection, role, expectedLoginName)
        } catch (error) {
          lastConnected?.release(error instanceof Error ? error : new Error(String(error)))
          throw error
        }
      },
    }),
  })
}
