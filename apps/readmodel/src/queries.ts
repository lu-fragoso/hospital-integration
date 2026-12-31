// A LEITURA — e ela é UMA, que é a coisa inteira desta fase.
//
// O fan-out da §7.3 responde a mesma pergunta com três requisições, em duas
// rodadas, contra três processos que precisam estar todos de pé. Aqui é um
// `SELECT` numa tabela, e o número é CONTADO e não afirmado: o pool deste
// serviço é aberto com um observador que incrementa um contador a cada
// consulta que o Kysely executa, e `benchmark/patient-history/` lê o contador
// antes e depois da chamada. Ver `apps/readmodel/src/service.ts` e
// `packages/persistence/src/database.ts`.
//
// A ORDEM É EXPLÍCITA E É A MESMA DO LADO PRIVILEGIADO — `ORDER BY kind,
// entry_id`, igual ao `GROUND_TRUTH_SQL` do benchmark. Sem ela, duas execuções
// poderiam devolver as mesmas linhas em ordens diferentes, o `sameDataGuard`
// recusaria publicar e o `results.json` não regeneraria idêntico. A Fase 3
// perdeu uma rodada exatamente aqui, com um `ORDER BY` apagado que ficou verde
// porque a tabela recém-semeada por acaso estava em ordem de identificador.
//
// O QUE ESTA RESPOSTA NÃO TEM: itens de prescrição, posologia, painel,
// analitos, medições. O modelo de leitura guarda o que a PERGUNTA pede e nada
// mais. É por isso que os bytes das duas estratégias NÃO são comparáveis como
// economia — o fan-out carrega tudo o que os três serviços devolvem, e isto
// carrega exatamente a resposta. Está declarado no README do benchmark.
import type { Kysely } from 'kysely'
import type { ReadModelDatabase } from './database.ts'

export interface HistoryEntry {
  readonly kind: 'exam' | 'prescription'
  readonly entryId: string
  readonly status: string
  /** A dispensação, para uma prescrição; o laudo, para um exame. */
  readonly linkedId: string | null
}

export interface PatientHistoryView {
  readonly patientId: string
  readonly entries: readonly HistoryEntry[]
}

/**
 * O HISTÓRICO COMPLETO DE UM PACIENTE, EM UMA LEITURA.
 *
 * Uma função, uma consulta, nenhuma composição. Se um dia alguém precisar de
 * um campo que mora noutra tabela, a resposta certa é a projeção passar a
 * gravá-lo aqui — não esta função ganhar um segundo `select`.
 */
export async function patientHistory(
  database: Kysely<ReadModelDatabase>,
  patientId: string,
): Promise<PatientHistoryView> {
  const rows = await database
    .selectFrom('patient_history')
    .select(['kind', 'entry_id', 'status', 'linked_id'])
    .where('patient_id', '=', patientId)
    .orderBy('patient_history.kind')
    .orderBy('patient_history.entry_id')
    .execute()
  return {
    patientId,
    entries: rows.map((row) => ({
      kind: row.kind,
      entryId: row.entry_id,
      status: row.status,
      linkedId: row.linked_id,
    })),
  }
}
