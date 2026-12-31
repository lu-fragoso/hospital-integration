// A §7.4 deixando de ser convenção — contra um Postgres de verdade.
//
// ESTE É O TESTE QUE FECHA A FASE 0, e ele só vale alguma coisa se cada verde
// aqui tiver UMA explicação possível. O projeto já publicou quatro testes que
// passavam pelo motivo errado, e este tem um modo de falha específico e muito
// confortável: **a conexão cair para o superusuário**. Superusuário ignora toda
// checagem de privilégio; um teste de negação conectado como um nunca fica
// vermelho, e a suíte inteira vira decoração sem nada parecer errado.
//
// Por isso o primeiro bloco não testa permissão nenhuma: ele testa QUEM está
// conectado, e inclui o controle negativo — a mesma asserção, com a conexão de
// admin, TEM de lançar. Sem esse controle, "a asserção de role passou" não
// distingue "a conexão é `ehr_app`" de "a asserção não consegue reprovar nada".
//
// E a negação é asserida pelo CÓDIGO `42501`, nunca pela mensagem: a mensagem
// muda com locale e com versão do Postgres, e um teste que depende dela fica
// vermelho numa máquina em português por um motivo que não é o do teste.
//
// PRÉ-REQUISITO: `docker compose up -d postgres`. Se o banco não estiver de pé,
// este arquivo FALHA — não pula. Um teste de integração que se desliga sozinho
// quando a infraestrutura não está lá é como uma suíte fica verde com o
// servidor quebrado.
import type { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyMigrations } from './runner.ts'
import { MIGRATIONS_DIRECTORY } from './migrations-directory.ts'
import { localEnvironment } from './environment.ts'
import { assertConnectedAs, connectAs, WrongConnectedRole } from './connection.ts'

/** `insufficient_privilege`. O único código que este arquivo aceita como negação. */
const INSUFFICIENT_PRIVILEGE = '42501'

/**
 * A consulta que atravessa a fronteira. É um `JOIN` legítimo, que um
 * desenvolvedor escreveria sem pensar duas vezes num banco monolítico: "quais
 * prescrições e qual o estoque do medicamento de cada uma".
 */
// ATUALIZADO NA FASE 1: a migration 005 trouxe `ehr.prescription_items`, e
// uma prescrição deixou de ter um medicamento só. A travessia continua sendo a
// mesma — `ehr` × `pharmacy` —, e a recusa continua sendo `42501`.
const CROSS_SERVICE_JOIN = `
  SELECT p.id AS prescription_id, i.quantity AS prescribed, s.quantity AS in_stock
    FROM ehr.prescriptions p
    JOIN ehr.prescription_items i ON i.prescription_id = p.id
    JOIN pharmacy.stock_items s ON s.medication_id = i.medication_id
   ORDER BY p.id, i.line_number`

interface PostgresError {
  readonly code?: string
  readonly message: string
}

function asPostgresError(error: unknown): PostgresError {
  if (error === null || typeof error !== 'object' || !('message' in error)) {
    throw new Error(`not a database error: ${String(error)}`)
  }
  const candidate = error as { code?: unknown; message: unknown }
  return {
    ...(typeof candidate.code === 'string' ? { code: candidate.code } : {}),
    message: String(candidate.message),
  }
}

/**
 * Roda a consulta esperando que ela seja NEGADA, e devolve o erro.
 *
 * Se a consulta tiver SUCESSO, esta função lança com a contagem de linhas que
 * voltaram — porque "não deu erro" e "deu o erro errado" são diagnósticos
 * diferentes e precisam de mensagens diferentes.
 */
async function denial(client: Client, sql: string): Promise<PostgresError> {
  try {
    const result = await client.query(sql)
    throw new Error(
      `expected a denial, but the statement succeeded and returned ${result.rowCount} row(s): ${sql}`,
    )
  } catch (error) {
    const postgres = asPostgresError(error)
    if (postgres.code === undefined) throw error
    return postgres
  }
}

const environment = localEnvironment()

let ehr: Client
let pharmacy: Client
let admin: Client
/**
 * O ROLE DO GATEWAY, acrescentado na Fase 3b.
 *
 * Ele existe nesta suíte pelo que NÃO pode: a camada que decide "este médico
 * pode ler este exame?" não enxerga o schema de serviço nenhum. É isso que
 * obriga o gateway a PERGUNTAR a posse ao serviço dono, pagando uma chamada
 * a mais — o preço que a §7.4 cobra da autorização, declarado na migration
 * 014 e em `apps/gateway/src/ownership.ts`.
 */
let gateway: Client

/**
 * O MODELO DE LEITURA, da Fase 4 — e o bloco dele é o que impede o CQRS deste
 * repositório de ser uma consulta com nome bonito.
 *
 * `readmodel_app` é dono de `readmodel` e NÃO alcança `ehr`, `pharmacy` nem
 * `laboratory`. É por isso que a projeção consome do BROKER: não existe
 * caminho de banco que a alimentasse, e o teste abaixo é a prova de que não
 * existe.
 */
let readmodel: Client

beforeAll(async () => {
  // Idempotente: num banco já migrado isto confere os checksums e não reaplica
  // nada. É o que permite rodar a suíte duas vezes seguidas.
  await applyMigrations(MIGRATIONS_DIRECTORY, environment)
  ehr = await connectAs('ehr_app', environment)
  pharmacy = await connectAs('pharmacy_app', environment)
  admin = await connectAs('admin', environment)
  gateway = await connectAs('gateway_app', environment)
  readmodel = await connectAs('readmodel_app', environment)
})

afterAll(async () => {
  await Promise.all([
    ehr?.end(),
    pharmacy?.end(),
    admin?.end(),
    gateway?.end(),
    readmodel?.end(),
  ])
})

describe('the connection is who the test says it is', () => {
  it('is ehr_app, authenticated as ehr_app, and not a superuser', async () => {
    const identity = await assertConnectedAs(ehr, 'ehr_app', 'ehr_app')
    expect(identity.currentUser).toBe('ehr_app')
    expect(identity.sessionUser).toBe('ehr_app')
    expect(identity.isSuperuser).toBe(false)
  })

  it('is pharmacy_app on the other connection', async () => {
    const identity = await assertConnectedAs(pharmacy, 'pharmacy_app', 'pharmacy_app')
    expect(identity.currentUser).toBe('pharmacy_app')
    expect(identity.isSuperuser).toBe(false)
  })

  it('CONTROL: the same assertion goes red when the connection is the superuser', async () => {
    // Sem este teste, "a asserção de role passou" não distingue "a conexão é
    // `ehr_app`" de "a asserção não consegue reprovar nada". Aqui a falha é
    // CONSTRUÍDA: a conexão de admin, afirmada como `ehr_app`.
    const adminIdentity = await assertConnectedAs(admin, 'admin', environment['POSTGRES_USER'] ?? '')
    expect(adminIdentity.isSuperuser).toBe(true)

    await expect(assertConnectedAs(admin, 'ehr_app', 'ehr_app')).rejects.toThrow(WrongConnectedRole)
    await expect(assertConnectedAs(admin, 'ehr_app', 'ehr_app')).rejects.toThrow(
      /current_user is "postgres"/,
    )
  })

  it('CONTROL: a non-admin role that were a superuser would be refused', async () => {
    // A terceira checagem de `assertConnectedAs`, exercitada: o admin É
    // superusuário, então afirmá-lo sob um papel de aplicação tem de falhar
    // POR SER SUPERUSUÁRIO, e não só por ter outro nome.
    await expect(
      assertConnectedAs(admin, 'ehr_app', environment['POSTGRES_USER'] ?? ''),
    ).rejects.toThrow(/is a superuser/)
  })
})

describe('a service reads its own schema', () => {
  it('ehr_app reads ehr.prescriptions, and the rows are there', async () => {
    // Controle POSITIVO. Sem ele, todas as negações abaixo seriam compatíveis
    // com um banco vazio ou com uma conexão que não enxerga nada.
    const result = await ehr.query<{ id: string }>('SELECT id FROM ehr.prescriptions ORDER BY id')
    expect(result.rows.map((row) => row.id)).toEqual(['PRE-00001', 'PRE-00002'])
  })

  it('pharmacy_app reads pharmacy.stock_items', async () => {
    const result = await pharmacy.query<{ medication_id: string; quantity: number }>(
      'SELECT medication_id, quantity FROM pharmacy.stock_items ORDER BY medication_id',
    )
    expect(result.rows).toEqual([
      { medication_id: 'MED-00001', quantity: 40 },
      { medication_id: 'MED-00002', quantity: 25 },
      // Os dois que a Fase 1 acrescentou: o de estoque deliberadamente
      // insuficiente e o da fixture de alergia.
      { medication_id: 'MED-00003', quantity: 1 },
      { medication_id: 'MED-00004', quantity: 30 },
    ])
  })
})

describe('the cross-service read is denied by the database', () => {
  it('ehr_app selecting from pharmacy.stock_items is refused with 42501', async () => {
    const error = await denial(ehr, 'SELECT * FROM pharmacy.stock_items')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('pharmacy_app selecting from ehr.prescriptions is refused with 42501', async () => {
    // A simetria importa: uma fronteira provada num sentido só é meia fronteira.
    const error = await denial(pharmacy, 'SELECT * FROM ehr.prescriptions')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('THE JOIN DOES NOT RUN — this is the executable evidence of the problem (§7.3)', async () => {
    const error = await denial(ehr, CROSS_SERVICE_JOIN)
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('CONTROL: the very same JOIN returns rows for a role that may cross', async () => {
    // Esta é a asserção que transforma a negação em evidência. Sem ela, o
    // `42501` acima seria compatível com uma consulta malformada, com uma
    // tabela inexistente ou com um schema vazio. Com ela, resta uma leitura só:
    // a consulta é legítima, os dados estão lá, e o que a impede é PERMISSÃO.
    const result = await admin.query<{
      prescription_id: string
      prescribed: number
      in_stock: number
    }>(CROSS_SERVICE_JOIN)
    expect(result.rows).toEqual([
      { prescription_id: 'PRE-00001', prescribed: 2, in_stock: 40 },
      { prescription_id: 'PRE-00002', prescribed: 1, in_stock: 25 },
    ])
  })

  it('CONTROL: a successful statement carries no error code at all', async () => {
    // O pino que impede a asserção de `42501` de ser vacuamente verdadeira:
    // `denial` LANÇA quando a consulta tem sucesso, em vez de devolver um erro
    // vazio que `expect(...).toBe('42501')` compararia com `undefined`.
    await expect(denial(ehr, 'SELECT 1')).rejects.toThrow(/expected a denial/)
  })
})

describe('the audit trail is append-only, and the database is what imposes it', () => {
  it('ehr_app may insert into audit.access_log', async () => {
    // AS TRÊS COLUNAS NOVAS SÃO DA MIGRATION 015, e elas são `NOT NULL` sem
    // default: um `INSERT` que esquecesse `transport` falharia em vez de
    // gravar "rest" para um acesso que veio por gRPC. É por isso que esta
    // linha mudou nesta fase, e a mudança aparece no diff.
    const inserted = await ehr.query<{ id: string }>(
      `INSERT INTO audit.access_log
         (subject, resource, resource_id, action, transport, policy, decision)
       VALUES ('CRM/MG 100001', 'prescription', 'PRE-00001', 'read', 'rest',
               'physician.prescription.read', 'allow')
       RETURNING id`,
    )
    expect(inserted.rows).toHaveLength(1)
  })

  it('refuses a row with no transport, because the column has no default', async () => {
    const error = await denial(
      ehr,
      `INSERT INTO audit.access_log (subject, resource, resource_id, action, policy, decision)
       VALUES ('CRM/MG 100001', 'prescription', 'PRE-00001', 'read', 'p', 'allow')`,
    )
    // `23502` é `not_null_violation`. O código, nunca a mensagem.
    expect(error.code).toBe('23502')
  })

  it('refuses a transport the platform does not have', async () => {
    const error = await denial(
      ehr,
      `INSERT INTO audit.access_log
         (subject, resource, resource_id, action, transport, policy, decision)
       VALUES ('CRM/MG 100001', 'prescription', 'PRE-00001', 'read', 'carrier-pigeon', 'p', 'allow')`,
    )
    // `23514` é `check_violation`: o `CHECK` da migration 015 é a terceira
    // declaração do conjunto `TRANSPORTS`, e as três têm de concordar.
    expect(error.code).toBe('23514')
  })

  it('ehr_app may NOT update it: 42501', async () => {
    const error = await denial(ehr, "UPDATE audit.access_log SET decision = 'deny'")
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('ehr_app may NOT delete from it: 42501', async () => {
    const error = await denial(ehr, 'DELETE FROM audit.access_log')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('ehr_app may NOT drop the table either, because it does not own the schema', async () => {
    // O `REVOKE` só vale enquanto quem escreve não for DONO. Se `ehr_app`
    // possuísse `audit`, ele poderia se reconceder tudo — e o append-only
    // seria uma convenção outra vez.
    const error = await denial(ehr, 'DROP TABLE audit.access_log')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })
})

describe('a table created by a LATER migration: the grant choice, under test', () => {
  // A escolha feita em `003-audit-append-only.sql`: `ALTER DEFAULT PRIVILEGES`
  // em vez de conceder em cada migration. `004-audit-decision-log.sql` não tem
  // nenhuma linha de `GRANT` — se a escolha estivesse errada, este bloco
  // ficaria vermelho exatamente como a aplicação ficaria em produção.
  it('ehr_app may insert into audit.decision_log without any GRANT written for it', async () => {
    const inserted = await ehr.query(
      `INSERT INTO audit.decision_log (subject, policy, decision)
       VALUES ('CRM/MG 100001', 'prescription.read', 'allow')
       RETURNING id`,
    )
    expect(inserted.rowCount).toBe(1)
  })

  it('and still may not update it: the default privileges grant SELECT and INSERT only', async () => {
    const error = await denial(ehr, "UPDATE audit.decision_log SET decision = 'deny'")
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('and the schema it does NOT have default privileges on stays unreachable', async () => {
    // O outro lado da mesma moeda: default privileges valem para o schema
    // nomeado e para o role nomeado. Nada do que a Farmácia criar amanhã passa
    // a ser legível pelo Prontuário por causa desta configuração.
    const error = await denial(ehr, 'SELECT * FROM pharmacy.stock_items')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })
})

describe('the gateway writes the trail and reads no service schema', () => {
  // ESTE BLOCO É A PROVA DO PREÇO. O gateway decide por RECURSO e, para isso,
  // precisa saber de quem o recurso é — e ele NÃO CONSEGUE perguntar ao banco.
  // As três negações abaixo são o motivo pelo qual existe uma rota de posse
  // em cada serviço dono.
  it('gateway_app is gateway_app, and is not a superuser', async () => {
    const identity = await assertConnectedAs(gateway, 'gateway_app', 'gateway_app')
    expect(identity.isSuperuser).toBe(false)
  })

  it('may insert a read into audit.access_log', async () => {
    const inserted = await gateway.query<{ id: string }>(
      `INSERT INTO audit.access_log
         (subject, resource, resource_id, action, transport, policy, decision)
       VALUES ('physician-with-care', 'exam', 'PAT-0001', 'read', 'graphql',
               'physician.exam.read', 'allow')
       RETURNING id`,
    )
    expect(inserted.rows).toHaveLength(1)
  })

  it('may NOT update the trail it writes: 42501', async () => {
    const error = await denial(gateway, "UPDATE audit.access_log SET decision = 'allow'")
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('may NOT delete from it either: 42501', async () => {
    const error = await denial(gateway, 'DELETE FROM audit.access_log')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('cannot read ehr.prescriptions: 42501', async () => {
    const error = await denial(gateway, 'SELECT * FROM ehr.prescriptions')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('cannot read laboratory.exams either, which is why ownership costs a call', async () => {
    const error = await denial(gateway, 'SELECT * FROM laboratory.exams')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('cannot read pharmacy.stock_items: 42501', async () => {
    const error = await denial(gateway, 'SELECT * FROM pharmacy.stock_items')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('CONTROL: it reads the trail it writes, so the denials above are about the schemas', async () => {
    // Sem este controle, as cinco negações acima passariam igualmente contra
    // um role sem permissão nenhuma — e "o gateway escreve a trilha e não lê
    // os serviços" seria metade de uma frase.
    const read = await gateway.query('SELECT count(*) FROM audit.access_log')
    expect(read.rowCount).toBe(1)
  })
})

describe('the read model is fed by the broker because nothing else can feed it', () => {
  // ESTE BLOCO É A PROVA DE QUE O CQRS É CQRS. Um modelo de leitura que
  // pudesse ler o schema dos serviços seria uma consulta com nome bonito: ele
  // atravessaria exatamente a fronteira que `yarn evidence:denied-join`
  // demonstra negada, e a projeção, o journal e o atraso em eventos seriam
  // cerimônia em volta de um `JOIN` que roda.
  it('readmodel_app is readmodel_app, and is not a superuser', async () => {
    const identity = await assertConnectedAs(readmodel, 'readmodel_app', 'readmodel_app')
    expect(identity.currentUser).toBe('readmodel_app')
    expect(identity.isSuperuser).toBe(false)
  })

  it('cannot read ehr.prescriptions: 42501', async () => {
    const error = await denial(readmodel, 'SELECT * FROM ehr.prescriptions')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('cannot read pharmacy.dispensations: 42501', async () => {
    const error = await denial(readmodel, 'SELECT * FROM pharmacy.dispensations')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('cannot read laboratory.exams: 42501', async () => {
    const error = await denial(readmodel, 'SELECT * FROM laboratory.exams')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('cannot read another service OUTBOX either, which is why the rebuild needs its own journal', async () => {
    // A pergunta óbvia sobre o reprocessamento é "por que não reler os
    // outboxes dos serviços em vez de guardar uma segunda cópia?". Esta é a
    // resposta, com o código de erro do Postgres: não há como. O preço — dado
    // duplicado — está no ADR-005.
    expect((await denial(readmodel, 'SELECT * FROM ehr.outbox')).code).toBe(INSUFFICIENT_PRIVILEGE)
    expect((await denial(readmodel, 'SELECT * FROM laboratory.outbox')).code).toBe(
      INSUFFICIENT_PRIVILEGE,
    )
  })

  it('CONTROL: it reads and writes its OWN schema, so the denials are about the others', async () => {
    // Sem este controle, as cinco negações acima passariam igualmente contra
    // um role sem permissão nenhuma.
    const read = await readmodel.query('SELECT count(*) FROM readmodel.patient_history')
    expect(read.rowCount).toBe(1)
    const journal = await readmodel.query(
      'SELECT count(*) FROM readmodel.projection_journal',
    )
    expect(journal.rowCount).toBe(1)
  })

  it('and the three services cannot read the read model either: the boundary is symmetric', async () => {
    // A fronteira não é "o modelo de leitura é privado dos serviços". Ela é
    // uma fronteira: nenhum dos dois lados alcança o outro. Um serviço que
    // pudesse ler a projeção começaria a decidir sobre dado derivado, e o
    // modelo de leitura deixaria de ser só leitura.
    expect((await denial(ehr, 'SELECT * FROM readmodel.patient_history')).code).toBe(
      INSUFFICIENT_PRIVILEGE,
    )
    expect((await denial(pharmacy, 'SELECT * FROM readmodel.patient_history')).code).toBe(
      INSUFFICIENT_PRIVILEGE,
    )
    expect((await denial(gateway, 'SELECT * FROM readmodel.patient_history')).code).toBe(
      INSUFFICIENT_PRIVILEGE,
    )
  })
})

describe('the migration ledger is out of reach of the application roles', () => {
  it('ehr_app cannot read it', async () => {
    // Se o serviço pudesse editar o ledger, ele poderia fazer uma migration
    // aplicada parecer pendente — e o mecanismo que cria a fronteira passaria a
    // ser modificável por quem a fronteira restringe.
    const error = await denial(ehr, 'SELECT * FROM migration_ledger.applied_migrations')
    expect(error.code).toBe(INSUFFICIENT_PRIVILEGE)
  })

  it('and the admin sees every migration recorded with the role that applied it', async () => {
    const result = await admin.query<{ filename: string; applied_as: string }>(
      'SELECT filename, applied_as FROM migration_ledger.applied_migrations ORDER BY filename',
    )
    expect(result.rows).toEqual([
      { filename: '000-bootstrap-roles-and-schemas.sql', applied_as: 'admin' },
      { filename: '001-ehr-core-tables.sql', applied_as: 'ehr_app' },
      { filename: '002-pharmacy-core-tables.sql', applied_as: 'pharmacy_app' },
      { filename: '003-audit-append-only.sql', applied_as: 'audit_owner' },
      { filename: '004-audit-decision-log.sql', applied_as: 'audit_owner' },
      { filename: '005-ehr-prescription-schema.sql', applied_as: 'ehr_app' },
      { filename: '006-ehr-messaging.sql', applied_as: 'ehr_app' },
      { filename: '007-pharmacy-fulfilment.sql', applied_as: 'pharmacy_app' },
      { filename: '008-pharmacy-messaging.sql', applied_as: 'pharmacy_app' },
      { filename: '009-saga-role-and-schema.sql', applied_as: 'admin' },
      { filename: '010-ehr-saga-log.sql', applied_as: 'ehr_app' },
      { filename: '011-pharmacy-saga-log-and-compensation.sql', applied_as: 'pharmacy_app' },
      { filename: '012-saga-orchestration-log.sql', applied_as: 'saga_app' },
      { filename: '013-laboratory-exams-and-reports.sql', applied_as: 'laboratory_app' },
      // A Fase 3b acrescentou duas, e cada uma pelo role que ela declara: o
      // superusuário cria o role (CREATE ROLE não é delegável) e o dono da
      // auditoria concede o que o gateway pode fazer na trilha dele.
      { filename: '014-gateway-role.sql', applied_as: 'admin' },
      { filename: '015-audit-read-access.sql', applied_as: 'audit_owner' },
      // A Fase 4 acrescentou duas, e NENHUMA delas precisou do superusuário:
      // o Laboratório ganhou outbox no schema dele, e o modelo de leitura
      // encheu um schema que a migration 000 já tinha criado com dono próprio.
      // Criar a fronteira antes do dado é o que torna isto possível.
      { filename: '016-laboratory-messaging.sql', applied_as: 'laboratory_app' },
      { filename: '017-readmodel-projection.sql', applied_as: 'readmodel_app' },
    ])
  })
})
