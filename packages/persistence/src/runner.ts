// O runner de migrations, escrito aqui em vez de escolhido numa prateleira.
//
// O CRITÉRIO ERA UM SÓ, e foi declarado no plano antes de o código existir:
// **aplicar cada migration como um ROLE DIFERENTE**. `node-pg-migrate` e
// `umzug` assumem uma conexão para a vida inteira do processo; trocar de role
// por arquivo significa trocar de conexão por arquivo, e nenhum dos dois expõe
// isso sem reescrever a parte que importa. Um runner que rodasse tudo como
// superusuário deixaria passar justamente o erro que este repositório quer
// impedir: um schema cujo dono não consegue criar a própria tabela.
//
// O custo declarado: ~150 linhas para manter, sem `down`, sem geração
// automática. `down` não está aqui de propósito — rollback de DDL em banco com
// dado é decisão operacional, não botão, e um `down` que ninguém roda é código
// morto com aparência de rede de segurança.
//
// O LEDGER É DO ADMIN. A tabela que registra o que já foi aplicado vive num
// schema próprio, criada e escrita pelo superusuário, e NENHUM role de
// aplicação recebe acesso a ela. Se o `ehr_app` pudesse editar o ledger, ele
// poderia fazer uma migration já aplicada parecer pendente — e a separação de
// schema deixaria de ser verificável pelo próprio mecanismo que a aplica.
//
// O CHECKSUM é calculado sobre o arquivo CRU, antes da substituição de senha.
// Duas razões: segredo nenhum entra no ledger, e o hash não muda quando a senha
// do ambiente muda. Ele existe para pegar migration editada DEPOIS de aplicada
// — o modo de falha em que o banco de um e o banco de outro divergem sem que o
// diff do repositório mostre nada.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from 'pg'
import { ADMIN_ROLE, isMigrationRole, type MigrationRole } from './roles.ts'
import { connectAs, type Environment } from './connection.ts'

export const LEDGER_SCHEMA = 'migration_ledger'
export const LEDGER_TABLE = 'applied_migrations'

/** `-- apply-as: <role>`, obrigatório, nas primeiras linhas do arquivo. */
const APPLY_AS = /^--\s*apply-as:\s*([a-z_]+)\s*$/m

/**
 * O único formato de substituição aceito, e a lista é fechada por construção:
 * só variáveis `POSTGRES_*_PASSWORD`. Uma substituição genérica transformaria a
 * migration num template, e um template é onde um `${}` esquecido vira SQL
 * executável vindo do ambiente.
 */
const PASSWORD_PLACEHOLDER = /\$\{(POSTGRES_[A-Z0-9_]+_PASSWORD)\}/g

export interface Migration {
  readonly filename: string
  readonly applyAs: MigrationRole
  readonly rawSql: string
  readonly checksum: string
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MigrationError'
  }
}

export function parseMigration(filename: string, rawSql: string): Migration {
  const match = APPLY_AS.exec(rawSql)
  const declared = match?.[1]
  if (declared === undefined) {
    throw new MigrationError(
      `${filename} has no "-- apply-as: <role>" header. The applying role is part of what this ` +
        'repository is demonstrating, so it is never implicit.',
    )
  }
  if (!isMigrationRole(declared)) {
    throw new MigrationError(`${filename} declares an unknown role "${declared}"`)
  }
  return {
    filename,
    applyAs: declared,
    rawSql,
    checksum: createHash('sha256').update(rawSql, 'utf8').digest('hex'),
  }
}

export function readMigrations(directory: string): readonly Migration[] {
  return readdirSync(directory)
    .filter((entry) => entry.endsWith('.sql'))
    .sort()
    .map((filename) => parseMigration(filename, readFileSync(join(directory, filename), 'utf8')))
}

export function substitutePasswords(sql: string, environment: Environment): string {
  return sql.replace(PASSWORD_PLACEHOLDER, (_whole, variable: string) => {
    const value = environment[variable]
    if (value === undefined || value.length === 0) {
      throw new MigrationError(
        `${variable} is referenced by a migration and is not set in the environment`,
      )
    }
    if (value.includes("'") || value.includes('\\')) {
      throw new MigrationError(
        `${variable} contains a quote or a backslash. The substitution is literal, so such a ` +
          'value would change the statement instead of filling it.',
      )
    }
    return value
  })
}

async function ensureLedger(admin: Client): Promise<void> {
  await admin.query(`CREATE SCHEMA IF NOT EXISTS ${LEDGER_SCHEMA}`)
  await admin.query(
    `CREATE TABLE IF NOT EXISTS ${LEDGER_SCHEMA}.${LEDGER_TABLE} (
       filename    text PRIMARY KEY,
       checksum    text NOT NULL,
       applied_as  text NOT NULL,
       -- Metadado operacional, não dado de domínio: now() aqui é deliberado e
       -- esta coluna nunca entra em artefato versionado.
       applied_at  timestamptz NOT NULL DEFAULT now()
     )`,
  )
  await admin.query(`REVOKE ALL ON SCHEMA ${LEDGER_SCHEMA} FROM PUBLIC`)
}

export interface AppliedMigration {
  readonly filename: string
  readonly appliedAs: MigrationRole
  readonly skipped: boolean
}

export interface MigrationReport {
  readonly applied: readonly AppliedMigration[]
}

/**
 * Aplica o que falta, uma conexão por arquivo, como o role que o arquivo
 * declara. Idempotente: rodar duas vezes não reaplica nada e confere o checksum
 * do que já estava lá.
 */
export async function applyMigrations(
  directory: string,
  environment: Environment,
  log: (line: string) => void = () => {},
): Promise<MigrationReport> {
  const migrations = readMigrations(directory)
  const admin = await connectAs(ADMIN_ROLE, environment)
  const applied: AppliedMigration[] = []
  try {
    await ensureLedger(admin)
    const ledger = await admin.query<{ filename: string; checksum: string }>(
      `SELECT filename, checksum FROM ${LEDGER_SCHEMA}.${LEDGER_TABLE}`,
    )
    const known = new Map(ledger.rows.map((row) => [row.filename, row.checksum]))

    for (const migration of migrations) {
      const recorded = known.get(migration.filename)
      if (recorded !== undefined) {
        if (recorded !== migration.checksum) {
          throw new MigrationError(
            `${migration.filename} was applied with checksum ${recorded} and now hashes to ` +
              `${migration.checksum}. An edited migration makes two databases diverge while the ` +
              'repository diff shows nothing.',
          )
        }
        applied.push({ filename: migration.filename, appliedAs: migration.applyAs, skipped: true })
        log(`skip  ${migration.filename} (already applied as ${migration.applyAs})`)
        continue
      }

      // Uma conexão POR MIGRATION, como o role declarado. `connectAs` já
      // confere current_user, session_user e rolsuper antes de devolver.
      const client = await connectAs(migration.applyAs, environment)
      try {
        await client.query('BEGIN')
        await client.query(substitutePasswords(migration.rawSql, environment))
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        await client.end()
      }

      await admin.query(
        `INSERT INTO ${LEDGER_SCHEMA}.${LEDGER_TABLE} (filename, checksum, applied_as)
         VALUES ($1, $2, $3)`,
        [migration.filename, migration.checksum, migration.applyAs],
      )
      applied.push({ filename: migration.filename, appliedAs: migration.applyAs, skipped: false })
      log(`apply ${migration.filename} as ${migration.applyAs}`)
    }
  } finally {
    await admin.end()
  }
  return { applied }
}
