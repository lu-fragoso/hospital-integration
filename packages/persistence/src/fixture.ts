// COMO O BANCO VOLTA AO ESTADO EM QUE AS MIGRATIONS O DEIXARAM.
//
// Dois consumidores precisam disso, e pelo mesmo motivo: `benchmark/patient-history/`
// tem de regenerar `results.json` BYTE A BYTE em duas execuções, e os testes
// de integração não podem depender da ordem em que o vitest os roda. As duas
// exigências são a mesma — "comece sempre do mesmo estado" — e duas
// implementações dela seriam dois estados iniciais.
//
// ───────────────────────────────────────────────────────────────────────────
// SÃO CINCO CONEXÕES, COM CINCO ROLES, E ISSO É PARTE DA EVIDÊNCIA DA §7.3.
//
// Não existe conexão que limpe os cinco schemas: `ehr_app` não alcança
// `pharmacy`, `pharmacy_app` não alcança `ehr`, `saga_app` — o role do
// mediador, que a Fase 2 trouxe — não alcança nenhum dos dois, `laboratory_app`
// — o terceiro serviço, que a Fase 3 trouxe — não alcança nenhum dos três, e
// `readmodel_app` — o lado de leitura, que a Fase 4 trouxe — não alcança
// nenhum dos quatro. Até a FAXINA do banco de demonstração custa uma conexão
// por schema, e o benchmark grava esse número no `results.json` por isso.
//
// Eram DUAS na Fase 1, TRÊS na Fase 2 e QUATRO na Fase 3. O número sobe porque
// o sistema ganha schema, não porque a faxina ficou mais cara — e é exatamente
// esse o custo que a §7.3 manda publicar: cada fronteira nova é mais uma
// conexão em tudo o que precisa atravessar o sistema inteiro. O modelo de
// leitura RESOLVE o custo da LEITURA e não resolve este: ele é mais um schema,
// e a duplicação de dado que ele traz está declarada no ADR-005.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE ELE APAGA E O QUE ELE NÃO APAGA.
//
// Ele apaga o que FOI CRIADO depois da migration e devolve as sequências ao
// ponto em que elas estavam. Ele NÃO reescreve as linhas de seed: elas
// continuam as que a migration gravou, e nenhuma linha deste arquivo repete o
// conteúdo delas. Repetir seria manter duas descrições do mesmo seed, e duas
// descrições é como elas divergem — o único dado de seed nomeado aqui são
// as QUANTIDADES de estoque, porque o benchmark as consome e alguém tem de
// saber ao que voltar. Esses números são conferidos contra o texto das
// migrations por `fixture.spec.ts`.
import { connectAs } from './connection.ts'
import type { Environment } from './connection.ts'

/** Os pacientes que a migration 001 grava. */
export const SEEDED_PATIENTS = ['PAT-0001', 'PAT-0002'] as const

/** As prescrições que a migration 001 grava e que a 005 migra para o esquema real. */
export const SEEDED_PRESCRIPTIONS = ['PRE-00001', 'PRE-00002'] as const

/**
 * O estoque como as migrations 002 e 007 o deixam.
 *
 * `fixture.spec.ts` extrai os mesmos pares do TEXTO das duas migrations e
 * compara: editar a quantidade de um medicamento numa migration sem atualizar
 * esta lista deixa o guarda vermelho, em vez de fazer o benchmark restaurar um
 * estoque que nunca existiu.
 */
export const SEEDED_STOCK = [
  { medicationId: 'MED-00001', quantity: 40 },
  { medicationId: 'MED-00002', quantity: 25 },
  { medicationId: 'MED-00003', quantity: 1 },
  { medicationId: 'MED-00004', quantity: 30 },
] as const

/**
 * Os exames que a migration 013 grava, com o estado em que ela os deixa.
 *
 * `EXM-00002` nasce `collected` de propósito: ele é o exame SEM laudo, e é
 * contra ele que o caminho "resultado pronto" roda. Um seed em que tudo já
 * está pronto não deixa nada para ficar pronto.
 *
 * Como `SEEDED_STOCK`, a lista é conferida contra o TEXTO da migration por
 * `fixture.spec.ts`: editar um lado sem o outro deixa o guarda vermelho em vez
 * de fazer a faxina restaurar um estado que nunca existiu.
 */
export const SEEDED_EXAMS = [
  { examId: 'EXM-00001', status: 'resulted' },
  { examId: 'EXM-00002', status: 'collected' },
  { examId: 'EXM-00003', status: 'collected' },
] as const

/** Os laudos que a migration 013 grava. Um só, o do `EXM-00001`. */
export const SEEDED_REPORTS = ['RPT-00001'] as const

/**
 * Os fatos que a migration 017 grava no JOURNAL do modelo de leitura.
 *
 * Eles são os eventos que teriam produzido as linhas de seed dos outros três
 * schemas, e existem porque aquelas linhas foram escritas por migration e
 * nunca passaram por um evento — uma projeção alimentada por evento não tem
 * como saber delas. A alternativa seria escrever as linhas de
 * `readmodel.patient_history` à mão, e aí o reprocessamento não as
 * reproduziria: o teste que separa CQRS de cache ficaria vermelho, com razão.
 *
 * Como `SEEDED_STOCK` e `SEEDED_EXAMS`, a lista é conferida contra o TEXTO da
 * migration por `fixture.spec.ts`.
 */
export const SEEDED_JOURNAL = [
  'EVT-SEED-00001',
  'EVT-SEED-00002',
  'EVT-SEED-00003',
  'EVT-SEED-00004',
  'EVT-SEED-00005',
  'EVT-SEED-00006',
] as const

export interface ResetReport {
  /** Quantas conexões foram precisas. É cinco, e o motivo está no topo deste arquivo. */
  readonly connections: number
  readonly roles: readonly string[]
}

function quoted(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(', ')
}

export async function resetToSeed(environment: Environment): Promise<ResetReport> {
  const seededPrescriptions = quoted([...SEEDED_PRESCRIPTIONS])
  const seededPatients = quoted([...SEEDED_PATIENTS])

  const ehr = await connectAs('ehr_app', environment)
  try {
    await ehr.query('BEGIN')
    await ehr.query(`DELETE FROM ehr.prescription_items WHERE prescription_id NOT IN (${seededPrescriptions})`)
    await ehr.query(`DELETE FROM ehr.prescriptions WHERE id NOT IN (${seededPrescriptions})`)
    // As duas do seed voltam a `pending` sem dispensação — é o estado em que a
    // migration 005 as deixa, e a restrição `prescriptions_fulfilment_is_consistent`
    // recusaria qualquer outra combinação.
    await ehr.query(
      `UPDATE ehr.prescriptions SET status = 'pending', dispensation_id = NULL
        WHERE id IN (${seededPrescriptions})`,
    )
    await ehr.query('DELETE FROM ehr.outbox')
    await ehr.query('DELETE FROM ehr.inbox')
    await ehr.query('DELETE FROM ehr.saga_log')
    await ehr.query('ALTER TABLE ehr.saga_log ALTER COLUMN sequence RESTART WITH 1')
    // A coluna `sequence` do outbox é uma IDENTITY, e apagar as linhas não a
    // rebobina. Deixá-la correr não mudaria nenhum artefato — `sequence` não
    // entra em `results.json` —, mas deixaria o benchmark medindo um banco
    // cujo estado depende de quantas vezes ele já rodou, que é o oposto do que
    // "comece sempre do mesmo estado" significa.
    await ehr.query('ALTER TABLE ehr.outbox ALTER COLUMN sequence RESTART WITH 1')
    await ehr.query(`DELETE FROM ehr.patient_allergies WHERE patient_id NOT IN (${seededPatients})`)
    await ehr.query(`DELETE FROM ehr.patients WHERE id NOT IN (${seededPatients})`)
    // `setval(seq, n)` deixa o PRÓXIMO `nextval` em n+1; `setval(seq, 1, false)`
    // deixa o próximo em 1. Os dois são usados: as sequências de agregado
    // continuam de onde o seed parou, as de evento recomeçam do zero.
    await ehr.query(
      `SELECT setval('ehr.prescription_number', (SELECT count(*) FROM ehr.prescriptions)),
              setval('ehr.patient_number',      (SELECT count(*) FROM ehr.patients)),
              setval('ehr.saga_number',         (SELECT count(*) FROM ehr.prescriptions)),
              setval('ehr.event_number', 1, false)`,
    )
    await ehr.query('COMMIT')
  } catch (error) {
    await ehr.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await ehr.end()
  }

  const pharmacy = await connectAs('pharmacy_app', environment)
  try {
    await pharmacy.query('BEGIN')
    await pharmacy.query('DELETE FROM pharmacy.dispensations')
    await pharmacy.query('DELETE FROM pharmacy.reservation_items')
    await pharmacy.query('DELETE FROM pharmacy.reservations')
    await pharmacy.query('DELETE FROM pharmacy.outbox')
    await pharmacy.query('DELETE FROM pharmacy.inbox')
    await pharmacy.query('DELETE FROM pharmacy.saga_log')
    await pharmacy.query('ALTER TABLE pharmacy.saga_log ALTER COLUMN sequence RESTART WITH 1')
    await pharmacy.query('ALTER TABLE pharmacy.outbox ALTER COLUMN sequence RESTART WITH 1')
    for (const item of SEEDED_STOCK) {
      await pharmacy.query(
        'UPDATE pharmacy.stock_items SET quantity = $2, reserved = 0 WHERE medication_id = $1',
        [item.medicationId, item.quantity],
      )
    }
    await pharmacy.query(
      `SELECT setval('pharmacy.reservation_number', 1, false),
              setval('pharmacy.dispensation_number', 1, false),
              setval('pharmacy.event_number', 1, false)`,
    )
    await pharmacy.query('COMMIT')
  } catch (error) {
    await pharmacy.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await pharmacy.end()
  }

  // O SCHEMA DO MEDIADOR. Ele não tem seed nenhum para restaurar — nasce
  // vazio e volta a vazio —, e mesmo assim precisa da sua própria conexão:
  // nenhum dos dois roles acima o alcança. É a fronteira aparecendo na faxina.
  const saga = await connectAs('saga_app', environment)
  try {
    await saga.query('BEGIN')
    await saga.query('DELETE FROM saga.saga_log')
    await saga.query('ALTER TABLE saga.saga_log ALTER COLUMN sequence RESTART WITH 1')
    await saga.query('DELETE FROM saga.outbox')
    await saga.query('ALTER TABLE saga.outbox ALTER COLUMN sequence RESTART WITH 1')
    await saga.query(
      `SELECT setval('saga.saga_number', 1, false),
              setval('saga.event_number', 1, false)`,
    )
    await saga.query('COMMIT')
  } catch (error) {
    await saga.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await saga.end()
  }

  // O TERCEIRO SERVIÇO. Ele não participa da saga e não tem outbox nem inbox
  // — ver `apps/laboratory/src/service.ts` para por quê —, mas tem agregado
  // próprio e sequência própria, e por isso precisa voltar ao seed como os
  // outros. E precisa da SUA conexão: nenhum dos três roles acima alcança o
  // schema `laboratory`.
  const laboratory = await connectAs('laboratory_app', environment)
  try {
    await laboratory.query('BEGIN')
    await laboratory.query(
      `DELETE FROM laboratory.measurements WHERE report_id NOT IN (${quoted([...SEEDED_REPORTS])})`,
    )
    await laboratory.query(
      `DELETE FROM laboratory.reports WHERE id NOT IN (${quoted([...SEEDED_REPORTS])})`,
    )
    await laboratory.query(
      `DELETE FROM laboratory.exams WHERE id NOT IN (${quoted(SEEDED_EXAMS.map((exam) => exam.examId))})`,
    )
    // Os três do seed voltam ao estado em que a migration 013 os deixou. É o
    // que desfaz um "resultado pronto" emitido durante uma demonstração: o
    // exame volta a `collected` e o laudo dele deixa de existir.
    for (const exam of SEEDED_EXAMS) {
      await laboratory.query('UPDATE laboratory.exams SET status = $2 WHERE id = $1', [
        exam.examId,
        exam.status,
      ])
    }
    // O OUTBOX E O INBOX DA FASE 4. O Laboratório publica desde que o modelo
    // de leitura passou a precisar dos exames; a faxina os esvazia pelo mesmo
    // motivo que esvazia os dos outros dois — um evento sobrando de uma
    // execução seria publicado pela seguinte.
    await laboratory.query('DELETE FROM laboratory.outbox')
    await laboratory.query('DELETE FROM laboratory.inbox')
    await laboratory.query('ALTER TABLE laboratory.outbox ALTER COLUMN sequence RESTART WITH 1')
    await laboratory.query(
      `SELECT setval('laboratory.exam_number',   (SELECT count(*) FROM laboratory.exams)),
              setval('laboratory.report_number', (SELECT count(*) FROM laboratory.reports)),
              setval('laboratory.event_number', 1, false)`,
    )
    await laboratory.query('COMMIT')
  } catch (error) {
    await laboratory.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await laboratory.end()
  }

  // O LADO DE LEITURA. Ele volta ao estado em que a migration 017 o deixou: a
  // tabela de resposta VAZIA, o journal com os seis fatos de seed e a posição
  // aplicada em zero.
  //
  // A tabela de resposta volta vazia de PROPÓSITO, e não por economia: é a
  // migration que define o estado inicial, e ali a projeção nasce atrasada em
  // seis eventos. Devolvê-la "já aplicada" faria a faxina produzir um estado
  // que o `yarn db:migrate` nunca produz — e aí o benchmark mediria um sistema
  // que não é o que sobe numa máquina limpa.
  const readmodel = await connectAs('readmodel_app', environment)
  try {
    await readmodel.query('BEGIN')
    await readmodel.query('DELETE FROM readmodel.patient_history')
    await readmodel.query('DELETE FROM readmodel.inbox')
    await readmodel.query(
      `DELETE FROM readmodel.projection_journal WHERE event_id NOT IN (${quoted([...SEEDED_JOURNAL])})`,
    )
    // A `position` do journal é uma IDENTITY, e apagar linhas não a rebobina.
    // Ela é devolvida ao ponto em que o seed a deixou — contado, não escrito:
    // um literal aqui teria de ser atualizado junto com a migration, e os dois
    // discordariam na primeira vez que alguém esquecesse.
    await readmodel.query(
      `SELECT setval(pg_get_serial_sequence('readmodel.projection_journal', 'position'),
                     (SELECT count(*) FROM readmodel.projection_journal))`,
    )
    await readmodel.query(
      `UPDATE readmodel.projection_state SET applied_position = 0 WHERE projection = 'patient_history'`,
    )
    await readmodel.query('COMMIT')
  } catch (error) {
    await readmodel.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await readmodel.end()
  }

  return {
    connections: 5,
    roles: ['ehr_app', 'pharmacy_app', 'saga_app', 'laboratory_app', 'readmodel_app'],
  }
}
