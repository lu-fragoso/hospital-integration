// `yarn evidence:denied-join` — o problema, antes da solução.
//
// A §7.3 pede que o leitor VEJA o problema antes de ver a arquitetura que o
// resolve, e que o problema seja executável em vez de afirmado. Este script é
// a primeira metade disso: ele conecta ao Postgres como `ehr_app`, mostra quem
// é a conexão, lê o que o Prontuário tem direito de ler, e então tenta o
// `JOIN` que qualquer um escreveria num banco monolítico — "quais prescrições,
// e quanto há em estoque do medicamento de cada uma".
//
// O banco recusa. Não "fica mais difícil", não "exige cuidado": não roda.
//
// E a última linha é a que fecha o argumento: a MESMA consulta, por um papel
// que pode atravessar, devolve as linhas. O que impede não é a consulta, não é
// a falta de dado e não é a ausência da tabela — é permissão.
//
// ATUALIZADO NA FASE 1. A migration 005 trouxe o esquema de prescrição de
// verdade: uma prescrição tem N linhas, e `ehr.prescriptions.medication_id`
// deu lugar a `ehr.prescription_items`. O `JOIN` atravessa a tabela de itens
// agora, e a pergunta que ele faz ficou MELHOR: "quais prescrições, com que
// medicamento, e quanto há de cada um na prateleira".
//
// O ARTEFATO VERSIONADO que captura esta mesma negação dentro de um JSON é
// `benchmark/patient-history/results.json`, e ele existe desde a Fase 1. Lá a
// consulta negada é a do HISTÓRICO (prescrições × dispensações), que é a
// pergunta que o fan-out substitui; aqui é a de ESTOQUE, que é a mais fácil de
// reconhecer como "o JOIN que qualquer um escreveria". São duas travessias
// diferentes da mesma fronteira, e as duas são recusadas com `42501`.
import { connectAs } from '../packages/persistence/src/connection.ts'
import { localEnvironment } from '../packages/persistence/src/environment.ts'

const CROSS_SERVICE_JOIN = `
  SELECT p.id AS prescription_id, i.medication_id, i.quantity AS prescribed,
         s.quantity AS in_stock
    FROM ehr.prescriptions p
    JOIN ehr.prescription_items i ON i.prescription_id = p.id
    JOIN pharmacy.stock_items s ON s.medication_id = i.medication_id
   ORDER BY p.id, i.line_number`

function write(line = ''): void {
  process.stdout.write(`${line}\n`)
}

async function attempt(label: string, run: () => Promise<unknown>): Promise<void> {
  write(`$ ${label}`)
  try {
    const rows = await run()
    write(`  OK   ${JSON.stringify(rows)}`)
  } catch (error) {
    const details = error as { code?: unknown; message?: unknown }
    write(`  DENIED  SQLSTATE ${String(details.code)} — ${String(details.message)}`)
  }
  write()
}

async function main(): Promise<void> {
  const environment = localEnvironment()
  const ehr = await connectAs('ehr_app', environment)
  const admin = await connectAs('admin', environment)
  try {
    const identity = await ehr.query(
      `SELECT current_user, session_user,
              (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_superuser`,
    )
    write('Connected identity (this is asserted by the suite, not just printed here):')
    write(`  ${JSON.stringify(identity.rows[0])}`)
    write()

    await attempt(
      'SELECT id, medication_id FROM ehr.prescription_items  -- its own schema',
      async () => {
        const result = await ehr.query(
          'SELECT prescription_id, medication_id, quantity FROM ehr.prescription_items ' +
            'ORDER BY prescription_id, line_number',
        )
        return result.rows
      },
    )

    await attempt('SELECT * FROM pharmacy.stock_items  -- another service', async () => {
      const result = await ehr.query('SELECT * FROM pharmacy.stock_items')
      return result.rows
    })

    await attempt('JOIN ehr.prescriptions x pharmacy.stock_items  -- the query nobody can run', async () => {
      const result = await ehr.query(CROSS_SERVICE_JOIN)
      return result.rows
    })

    await attempt("UPDATE audit.access_log SET decision = 'deny'  -- append-only", async () => {
      const result = await ehr.query("UPDATE audit.access_log SET decision = 'deny'")
      return result.rowCount
    })

    write('--- and the control, which is what makes the denials mean something ---')
    write()
    await attempt('the very same JOIN, as a role that may cross both schemas', async () => {
      const result = await admin.query(CROSS_SERVICE_JOIN)
      return result.rows
    })

    write('The query is well formed. The data is there. What stops it is permission.')
    write('Nothing in this repository solves that yet — CQRS arrives in phase 4.')
  } finally {
    await ehr.end()
    await admin.end()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exitCode = 1
})
