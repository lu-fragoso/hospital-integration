// O runner lido sem banco: o que ele decide ANTES de abrir conexão.
//
// Estes testes existem porque o runner tem três decisões que, erradas,
// produzem exatamente o verde falso que este projeto já encontrou quatro vezes
// no repositório irmão:
//
//   1. qual ROLE aplica cada arquivo — se ele ignorasse o cabeçalho e usasse o
//      admin para tudo, todas as migrations passariam e a separação de schema
//      nunca seria exercitada pelo próprio mecanismo que a cria;
//   2. a ORDEM — `010` antes de `002` em ordenação numérica ingênua;
//   3. a substituição de senha — um placeholder não resolvido viraria SQL
//      literal `'${POSTGRES_..._PASSWORD}'`, o `CREATE ROLE` passaria, e o
//      login do serviço falharia só na Fase 1.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MIGRATIONS_DIRECTORY } from './migrations-directory.ts'
import { MigrationError, parseMigration, readMigrations, substitutePasswords } from './runner.ts'
import { ADMIN_ROLE } from './roles.ts'

const migrations = readMigrations(MIGRATIONS_DIRECTORY)

/**
 * O SQL sem os comentários.
 *
 * As varreduras abaixo perguntam o que o banco VAI EXECUTAR, e comentário não
 * é executado. Sem isto, a frase "nenhum `DEFAULT now()` em tabela de domínio",
 * escrita num comentário para explicar a regra, FAZ a varredura falhar — o
 * guarda ficaria vermelho por causa da própria documentação dele, e a correção
 * óbvia seria apagar a explicação. Guardas que punem a prosa certa são
 * desligados em duas semanas.
 */
function withoutComments(sql: string): string {
  return sql
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
}

describe('the migration set, as it stands in phase 4', () => {
  it('is the eighteen files, in the order the filenames impose', () => {
    // Pino literal, não contagem. Uma migration nova é um ato deliberado e tem
    // de aparecer num diff de teste; uma migration que SUMIU tem de ficar
    // vermelha em vez de ser varrida em silêncio.
    expect(migrations.map((migration) => migration.filename)).toEqual([
      '000-bootstrap-roles-and-schemas.sql',
      '001-ehr-core-tables.sql',
      '002-pharmacy-core-tables.sql',
      '003-audit-append-only.sql',
      '004-audit-decision-log.sql',
      '005-ehr-prescription-schema.sql',
      '006-ehr-messaging.sql',
      '007-pharmacy-fulfilment.sql',
      '008-pharmacy-messaging.sql',
      '009-saga-role-and-schema.sql',
      '010-ehr-saga-log.sql',
      '011-pharmacy-saga-log-and-compensation.sql',
      '012-saga-orchestration-log.sql',
      '013-laboratory-exams-and-reports.sql',
      '014-gateway-role.sql',
      '015-audit-read-access.sql',
      // AS DUAS DA FASE 4. A 016 desfaz a decisão da Fase 3 de o Laboratório
      // não ter outbox — ele passou a ter porque o modelo de leitura precisa
      // dos exames —, e a 017 enche o schema `readmodel`, que a migration 000
      // criou vazio na Fase 0.
      '016-laboratory-messaging.sql',
      '017-readmodel-projection.sql',
    ])
  })

  it('applies three files as the superuser, and all three exist to create a role', () => {
    // Esta é a asserção que impede o modo de falha mais confortável do
    // repositório: fazer tudo como `postgres` porque funciona sempre.
    //
    // SÃO TRÊS A PARTIR DA FASE 3b, e as três têm a MESMA justificativa
    // estrutural: `CREATE ROLE` não é delegável. A segunda nasceu com o
    // mediador da saga, a terceira com o gateway. Nenhuma outra migration pode
    // entrar nesta lista sem que o diff deste teste mostre.
    const asAdmin = migrations.filter((migration) => migration.applyAs === ADMIN_ROLE)
    expect(asAdmin.map((migration) => migration.filename)).toEqual([
      '000-bootstrap-roles-and-schemas.sql',
      '009-saga-role-and-schema.sql',
      // A Fase 3b cria `gateway_app`, e `CREATE ROLE` não é delegável. É a
      // MESMA exceção estrutural das duas acima, e não uma terceira.
      '014-gateway-role.sql',
    ])
  })

  it('applies each schema migration as the role that owns that schema', () => {
    expect(
      migrations.map((migration) => `${migration.filename} -> ${migration.applyAs}`),
    ).toEqual([
      '000-bootstrap-roles-and-schemas.sql -> admin',
      '001-ehr-core-tables.sql -> ehr_app',
      '002-pharmacy-core-tables.sql -> pharmacy_app',
      '003-audit-append-only.sql -> audit_owner',
      '004-audit-decision-log.sql -> audit_owner',
      '005-ehr-prescription-schema.sql -> ehr_app',
      '006-ehr-messaging.sql -> ehr_app',
      '007-pharmacy-fulfilment.sql -> pharmacy_app',
      '008-pharmacy-messaging.sql -> pharmacy_app',
      '009-saga-role-and-schema.sql -> admin',
      '010-ehr-saga-log.sql -> ehr_app',
      '011-pharmacy-saga-log-and-compensation.sql -> pharmacy_app',
      '012-saga-orchestration-log.sql -> saga_app',
      // O TERCEIRO SERVIÇO, pelo seu próprio dono. O role e o schema já
      // existiam desde a migration 000 — a Fase 0 criou a fronteira de todos
      // de uma vez —, e por isso a 013 NÃO precisa do superusuário.
      '013-laboratory-exams-and-reports.sql -> laboratory_app',
      // O GATEWAY, da Fase 3b, e as duas linhas dizem a divisão de poder: o
      // superusuário CRIA o role, e o dono da auditoria concede o que ele
      // pode fazer na trilha. Se o gateway fosse dono do schema de auditoria,
      // o `REVOKE UPDATE, DELETE` seria reversível por quem ele restringe.
      '014-gateway-role.sql -> admin',
      '015-audit-read-access.sql -> audit_owner',
      // AS DUAS DA FASE 4, cada uma pelo dono do schema que ela toca. Nenhuma
      // delas precisa do superusuário: o role `readmodel_app` e o schema
      // `readmodel` existem desde a migration 000, e é por isso que encher o
      // schema não é mexer em permissão com dado dentro.
      '016-laboratory-messaging.sql -> laboratory_app',
      '017-readmodel-projection.sql -> readmodel_app',
    ])
  })

  it('hashes each file, and two files do not share a checksum', () => {
    const checksums = new Set(migrations.map((migration) => migration.checksum))
    expect(checksums.size).toBe(migrations.length)
    for (const migration of migrations) {
      expect(migration.checksum, migration.filename).toMatch(/^[0-9a-f]{64}$/)
    }
  })
})

describe('the audit migration keeps REVOKE after GRANT, which is the whole point of it', () => {
  // A armadilha registrada no spike de 25/12: invertida, a ordem deixa o
  // `audit` mutável sem nada falhar. Um comentário no SQL não impede a
  // inversão; este teste impede.
  const sql = readFileSync(join(MIGRATIONS_DIRECTORY, '003-audit-append-only.sql'), 'utf8')

  it('grants before it revokes', () => {
    const grant = sql.indexOf('GRANT SELECT, INSERT ON audit.access_log')
    const revoke = sql.indexOf('REVOKE UPDATE, DELETE ON audit.access_log')
    expect(grant).toBeGreaterThan(-1)
    expect(revoke).toBeGreaterThan(-1)
    expect(revoke).toBeGreaterThan(grant)
  })

  it('declares default privileges for the role that will create the later tables', () => {
    expect(sql).toContain('ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner IN SCHEMA audit')
  })
})

describe('the later audit table carries no grant of its own, on purpose', () => {
  // Se alguém "consertar" a migration 004 acrescentando um GRANT, a escolha
  // entre conceder-por-migration e ALTER DEFAULT PRIVILEGES deixa de ser
  // testada — e o teste de integração que a exercita passaria a verde por outro
  // motivo. É o modo de falha nº 1 da lista do projeto.
  const sql = readFileSync(join(MIGRATIONS_DIRECTORY, '004-audit-decision-log.sql'), 'utf8')

  it('contains no GRANT statement', () => {
    expect(sql).not.toMatch(/^\s*GRANT /m)
  })
})

describe('a migration without a declared role is refused, loudly', () => {
  it('refuses a file with no apply-as header', () => {
    expect(() => parseMigration('x.sql', 'CREATE TABLE t (id int);')).toThrow(MigrationError)
    expect(() => parseMigration('x.sql', 'CREATE TABLE t (id int);')).toThrow(/apply-as/)
  })

  it('refuses a file that names a role this repository does not have', () => {
    expect(() => parseMigration('x.sql', '-- apply-as: root\nSELECT 1;')).toThrow(/unknown role/)
  })

  it('reads the role from the header, not from the filename', () => {
    // O nome do arquivo é convenção; o cabeçalho é o contrato. Um arquivo
    // chamado `009-ehr-...` aplicado como `pharmacy_app` tem de ser possível
    // de ler — e, sendo possível, tem de ser visível na listagem acima.
    expect(parseMigration('009-ehr-whatever.sql', '-- apply-as: pharmacy_app\nSELECT 1;').applyAs)
      .toBe('pharmacy_app')
  })
})

describe('password substitution', () => {
  it('fills every placeholder from the environment', () => {
    expect(
      substitutePasswords("PASSWORD '${POSTGRES_EHR_APP_PASSWORD}'", {
        POSTGRES_EHR_APP_PASSWORD: 'secret',
      }),
    ).toBe("PASSWORD 'secret'")
  })

  it('refuses to run with a placeholder it cannot fill', () => {
    expect(() => substitutePasswords("PASSWORD '${POSTGRES_EHR_APP_PASSWORD}'", {})).toThrow(
      /POSTGRES_EHR_APP_PASSWORD is referenced/,
    )
  })

  it('refuses a value that would change the statement instead of filling it', () => {
    // Substituição literal dentro de uma string SQL: uma aspa no valor fecha a
    // string e o resto vira comando. Não é injeção vinda de usuário — é um
    // arquivo de ambiente mal escrito —, e o modo de falha é o mesmo.
    expect(() =>
      substitutePasswords("PASSWORD '${POSTGRES_EHR_APP_PASSWORD}'", {
        POSTGRES_EHR_APP_PASSWORD: "oops'; DROP SCHEMA ehr CASCADE; --",
      }),
    ).toThrow(/quote or a backslash/)
  })

  it('leaves a non-password placeholder alone', () => {
    // A lista é fechada por construção: só `POSTGRES_*_PASSWORD`. Uma
    // substituição genérica transformaria a migration num template.
    const sql = 'SELECT ${HOME};'
    expect(substitutePasswords(sql, { HOME: '/root' })).toBe(sql)
  })

  it('never lets a placeholder reach the database unresolved', () => {
    for (const migration of migrations) {
      const filled = withoutComments(
        substitutePasswords(migration.rawSql, {
          POSTGRES_EHR_APP_PASSWORD: 'a',
          POSTGRES_PHARMACY_APP_PASSWORD: 'b',
          POSTGRES_LABORATORY_APP_PASSWORD: 'c',
          POSTGRES_READMODEL_APP_PASSWORD: 'd',
          POSTGRES_AUDIT_OWNER_PASSWORD: 'e',
          POSTGRES_SAGA_APP_PASSWORD: 'f',
          POSTGRES_GATEWAY_APP_PASSWORD: 'g',
        }),
      )
      expect(filled, migration.filename).not.toContain('${')
    }
  })

  it('CONTROL: stripping comments does not strip the statements', () => {
    // Sem este pino, um `withoutComments` que devolvesse string vazia faria
    // TODAS as varreduras deste arquivo passarem sem ter lido nada.
    for (const migration of migrations) {
      expect(withoutComments(migration.rawSql).trim().length, migration.filename).toBeGreaterThan(
        80,
      )
    }
    expect(withoutComments(['-- comment only', 'SELECT 1; -- trailing'].join('\n')).trim()).toBe(
      'SELECT 1;',
    )
  })
})

describe('no domain table carries DEFAULT now()', () => {
  // Regra global do plano: o instante do domínio vem do `Clock` injetado. Com
  // `now()` no default, nenhum teste de saga consegue pinar uma ordem e nenhum
  // `results.json` lido do banco é estável entre duas execuções.
  //
  // A exceção declarada é o schema `audit` — e o ledger de migrations, que é
  // metadado operacional e nunca entra em artefato versionado.
  const domainMigrations = migrations.filter(
    (migration) => !migration.filename.includes('audit') && migration.applyAs !== ADMIN_ROLE,
  )

  it('scans the migrations that create domain tables, and there are twelve of them', () => {
    // O piso da varredura. Sem ele, um filtro que parasse de casar deixaria
    // este bloco verde tendo lido zero arquivos.
    expect(domainMigrations.map((migration) => migration.filename)).toEqual([
      '001-ehr-core-tables.sql',
      '002-pharmacy-core-tables.sql',
      '005-ehr-prescription-schema.sql',
      '006-ehr-messaging.sql',
      '007-pharmacy-fulfilment.sql',
      '008-pharmacy-messaging.sql',
      '010-ehr-saga-log.sql',
      '011-pharmacy-saga-log-and-compensation.sql',
      '012-saga-orchestration-log.sql',
      '013-laboratory-exams-and-reports.sql',
      // AS DUAS DA FASE 3b NÃO ESTÃO AQUI, e a ausência das duas tem motivo
      // diferente: a 014 é aplicada pelo SUPERUSUÁRIO (ela cria um role, e
      // `CREATE ROLE` não é delegável), e a 015 toca o schema `audit`, que é a
      // exceção declarada do determinismo. Nenhuma das duas cria tabela de
      // domínio.
      //
      // AS DUAS DA FASE 4 ESTÃO, e as duas carregam instante: `occurred_at`
      // no outbox do Laboratório e no journal do modelo de leitura,
      // `received_at` nos dois inboxes. NENHUMA tem `DEFAULT now()` — o
      // instante vem do `Clock` injetado, e é o que permite ao artefato da
      // §7.3 regenerar byte a byte.
      '016-laboratory-messaging.sql',
      '017-readmodel-projection.sql',
    ])
  })

  it('finds no DEFAULT now() in any of them', () => {
    for (const migration of domainMigrations) {
      expect(withoutComments(migration.rawSql), migration.filename).not.toMatch(
        /DEFAULT\s+now\s*\(/i,
      )
    }
  })

  it('finds DEFAULT now() in the audit migrations, because that is the declared exception', () => {
    // A exceção é exercitada em vez de só escrita: se alguém remover o relógio
    // real da auditoria, a decisão muda e este teste é onde ela aparece.
    const auditMigrations = migrations.filter((migration) => migration.filename.includes('audit'))
    expect(auditMigrations).toHaveLength(3)
    // A 015 é a exceção DA exceção: ela ESTENDE a trilha com três colunas e
    // não cria tabela nenhuma, então não há `DEFAULT now()` nela. O que ela
    // tem são dois `DROP DEFAULT`, que é o oposto — ver o comentário no topo
    // daquele arquivo para por que o default existe e por que ele sai.
    const creating = auditMigrations.filter(
      (migration) => !migration.filename.includes('015-'),
    )
    expect(creating).toHaveLength(2)
    for (const migration of creating) {
      expect(withoutComments(migration.rawSql), migration.filename).toMatch(/DEFAULT now\(\)/)
    }
    const extending = auditMigrations.find((migration) => migration.filename.includes('015-'))
    expect(withoutComments(extending?.rawSql ?? ''), '015').toMatch(/DROP DEFAULT/)
  })
})
