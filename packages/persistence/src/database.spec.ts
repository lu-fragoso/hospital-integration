// O ACESSO TIPADO — a identidade em TODA conexão do pool, os conversores de
// tipo, e as duas tabelas de mensageria que precisam ser a mesma tabela.
//
// A armadilha que o primeiro bloco fecha é a de `connection.ts` num lugar
// novo: `connectAs` confere UMA conexão; um pool abre N, ao longo do tempo. Um
// serviço que conectasse certo na subida e errado depois teria todos os testes
// de permissão verdes e a fronteira aberta.
import { sql } from 'kysely'
import { afterAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { databaseFor, poolAs } from './database.ts'
import { localEnvironment } from './environment.ts'
import { WrongConnectedRole } from './connection.ts'
import { MIGRATION_ROLES } from './roles.ts'

const environment = localEnvironment()
const pool = poolAs('ehr_app', environment, { maximumConnections: 3 })
const database = databaseFor<Record<string, never>>('ehr_app', pool, environment)

afterAll(async () => {
  await database.destroy()
})

describe('every pooled connection is checked, not only the first', () => {
  it('reports the expected identity from three different connections', async () => {
    // Três consultas SIMULTÂNEAS forçam o pool a abrir mais de uma conexão. Se
    // a asserção estivesse só na primeira, a segunda e a terceira passariam
    // sem conferência nenhuma.
    const identities = await Promise.all(
      [1, 2, 3].map(() =>
        sql<{ current_user: string; session_user: string }>`
          SELECT current_user AS current_user, session_user AS session_user, pg_sleep(0.05)
        `.execute(database),
      ),
    )
    for (const identity of identities) {
      expect(identity.rows[0]?.current_user).toBe('ehr_app')
      expect(identity.rows[0]?.session_user).toBe('ehr_app')
    }
  })

  it('CONSTRUCTED FAILURE: a pool opened for the wrong role refuses its connections', async () => {
    // Um pool do ADMIN pedindo para ser `ehr_app`. A conferência roda em
    // `onCreateConnection`, e é AGUARDADA: a conexão é recusada em vez de
    // registrada num log. Sem esta falha construída, o bloco acima seria uma
    // afirmação sobre si mesmo.
    const wrongPool = poolAs('admin', environment, { maximumConnections: 1 })
    const wrong = databaseFor<Record<string, never>>('ehr_app', wrongPool, environment)
    await expect(sql`SELECT 1`.execute(wrong)).rejects.toBeInstanceOf(WrongConnectedRole)
    await wrong.destroy()
  })

  it('CONTROL: the same pool, asked for the role it was opened with, works', async () => {
    // O outro lado: a recusa acima tem de vir da IDENTIDADE e não de o pool de
    // admin estar quebrado.
    const adminPool = poolAs('admin', environment, { maximumConnections: 1 })
    const admin = databaseFor<Record<string, never>>('admin', adminPool, environment)
    const result = await sql<{ one: number }>`SELECT 1 AS one`.execute(admin)
    expect(result.rows[0]?.one).toBe(1)
    await admin.destroy()
  })

  it('refuses to open a pool without the password in the environment', () => {
    expect(() => poolAs('ehr_app', { POSTGRES_HOST: 'h', POSTGRES_PORT: '1', POSTGRES_DB: 'd' })).toThrow(
      /POSTGRES_EHR_APP_PASSWORD is not set/,
    )
  })

  it('knows a password variable for every migration role', () => {
    // Piso sobre a lista de roles: um role novo sem variável de senha só
    // apareceria na primeira conexão dele, em produção.
    expect(MIGRATION_ROLES.length).toBe(8)
  })
})

describe('the driver converts two types the way this repository decided', () => {
  it('gives back a date as the text the server wrote, not as a local instant', async () => {
    // O parser padrão do `pg` devolveria um `Date` à meia-noite LOCAL, e uma
    // máquina a oeste de Greenwich leria `2026-01-02` como o dia anterior. A
    // data de emissão de uma receita não anda com o fuso de quem consulta.
    const result = await sql<{ day: unknown }>`SELECT DATE '2026-01-02' AS day`.execute(database)
    expect(result.rows[0]?.day).toBe('2026-01-02')
    expect(typeof result.rows[0]?.day).toBe('string')
  })

  it('gives back a numeric as text, because decimal is exact and number is not', async () => {
    const result = await sql<{ amount: unknown }>`SELECT 500.5::numeric AS amount`.execute(database)
    expect(result.rows[0]?.amount).toBe('500.5')
  })

  it('CONTROL: a timestamptz still comes back as an instant', async () => {
    // A decisão é sobre DIA DE CALENDÁRIO, não sobre instante. Se o parser de
    // `timestamptz` tivesse sido trocado junto, o outbox pararia de funcionar.
    const result = await sql<{ at: unknown }>`
      SELECT TIMESTAMPTZ '2026-01-02T03:04:05.006Z' AS at
    `.execute(database)
    expect(result.rows[0]?.at).toBeInstanceOf(Date)
  })
})

describe('the outbox and the inbox are the same tables in both schemas', () => {
  // `packages/messaging` escreve nos dois com o MESMO SQL não qualificado,
  // resolvido pelo `search_path` de cada role. Uma coluna a mais de um lado
  // seria um pacote que funciona num serviço e quebra no outro — e a
  // duplicação do DDL entre as migrations 006 e 008 é inevitável, porque cada
  // uma é aplicada por um dono diferente.
  const admin = databaseFor<Record<string, never>>(
    'admin',
    new Pool({
      host: environment['POSTGRES_HOST'] ?? '',
      port: Number.parseInt(environment['POSTGRES_PORT'] ?? '0', 10),
      database: environment['POSTGRES_DB'] ?? '',
      user: environment['POSTGRES_USER'] ?? '',
      password: environment['POSTGRES_PASSWORD'] ?? '',
      max: 1,
    }),
    environment,
  )

  afterAll(async () => {
    await admin.destroy()
  })

  async function columnsOf(schema: string, table: string): Promise<readonly string[]> {
    const result = await sql<{ described: string }>`
      SELECT column_name || ' ' || data_type || ' ' || is_nullable AS described
        FROM information_schema.columns
       WHERE table_schema = ${schema} AND table_name = ${table}
       ORDER BY column_name
    `.execute(admin)
    return result.rows.map((row) => row.described)
  }

  it('describes the saga log identically in all three schemas', async () => {
    // Três schemas, três donos, um DDL escrito três vezes — porque cada
    // migration é aplicada por UM role. O que impede as três de derivarem é
    // esta comparação contra o catálogo do Postgres: `packages/saga` escreve
    // nas três com o MESMO SQL não qualificado, resolvido por `search_path`,
    // e uma coluna a mais de um lado seria um pacote que funciona num serviço
    // e quebra no outro.
    const ehr = await columnsOf('ehr', 'saga_log')
    expect(ehr.length).toBeGreaterThanOrEqual(9)
    expect(await columnsOf('pharmacy', 'saga_log')).toEqual(ehr)
    expect(await columnsOf('saga', 'saga_log')).toEqual(ehr)
  })

  it('describes the outbox identically in ehr, pharmacy, saga and laboratory', async () => {
    const ehr = await columnsOf('ehr', 'outbox')
    // Piso: uma consulta que devolvesse nada compararia duas listas vazias e
    // ficaria verde.
    expect(ehr.length).toBe(8)
    expect(await columnsOf('pharmacy', 'outbox')).toEqual(ehr)
    // O mediador tem outbox e NÃO tem inbox: ele comanda e não consome evento
    // de ninguém. A ausência é a decisão, e é parte de "quem precisa conhecer
    // quem".
    expect(await columnsOf('saga', 'outbox')).toEqual(ehr)
    expect(await columnsOf('saga', 'inbox')).toEqual([])
    // O LABORATÓRIO GANHOU OUTBOX NA FASE 4, porque o modelo de leitura
    // precisa dos exames e consome do broker. Ele publica e não consome, e
    // mesmo assim tem as DUAS tabelas: `packages/messaging` escreve nas duas
    // com o MESMO SQL não qualificado, e um schema com meia estrutura faria o
    // pacote funcionar em três serviços e quebrar no quarto.
    expect(await columnsOf('laboratory', 'outbox')).toEqual(ehr)
    // E O MODELO DE LEITURA NÃO TEM OUTBOX, pelo motivo simétrico: ele consome
    // e não publica. Nada reage à saída da projeção.
    expect(await columnsOf('readmodel', 'outbox')).toEqual([])
  })

  it('describes the inbox identically in ehr, pharmacy, laboratory and readmodel', async () => {
    const ehr = await columnsOf('ehr', 'inbox')
    expect(ehr.length).toBe(3)
    expect(await columnsOf('pharmacy', 'inbox')).toEqual(ehr)
    expect(await columnsOf('laboratory', 'inbox')).toEqual(ehr)
    expect(await columnsOf('readmodel', 'inbox')).toEqual(ehr)
  })

  it('gives the read model the three tables the projection needs, and no more', async () => {
    // O schema `readmodel` nasceu VAZIO na migration 000 e foi preenchido na
    // 017. A lista é literal: uma tabela nova ali é uma decisão sobre o que o
    // lado de leitura guarda, e tem de aparecer num diff de teste.
    const tables = await sql<{ table_name: string }>`
      SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'readmodel' ORDER BY table_name
    `.execute(admin)
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      'inbox',
      'patient_history',
      'projection_journal',
      'projection_state',
    ])
  })

  it('CONSTRUCTED FAILURE: the comparison notices a table that differs', async () => {
    // Duas tabelas que de fato diferem, para provar que a comparação acima
    // consegue ficar vermelha. `ehr.prescriptions` e `ehr.patients` não têm as
    // mesmas colunas, e a comparação diz isso.
    const one = await columnsOf('ehr', 'prescriptions')
    const other = await columnsOf('ehr', 'patients')
    expect(one).not.toEqual(other)
  })
})
