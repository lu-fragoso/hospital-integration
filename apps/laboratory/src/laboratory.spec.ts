// O LABORATÓRIO contra o Postgres de verdade: leitura, os dois comandos, as
// recusas, e a FRONTEIRA.
//
// A fronteira é a parte que não é sobre este serviço: `laboratory_app` é o
// quarto role do banco, e a §7.4 só significa alguma coisa se o banco RECUSAR
// a travessia. O teste assere o SQLSTATE, nunca a mensagem — texto muda com
// locale e versão do servidor.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { connectAs, localEnvironment, resetToSeed } from '@hospital/persistence'
import { CountingClock, SequenceIdFactory } from '@hospital/messaging'
import { ContractViolation } from '@hospital/contracts'
import { openLaboratoryDatabase } from './database.ts'
import { examOf, examsOfPatient } from './queries.ts'
import { requestExam, UnknownPanel } from './exam-request.ts'
import { emitReport, type ReportEmissionDependencies } from './report-emission.ts'
import { ResultNotificationHub } from './notifications.ts'
import {
  ExamAlreadyReported,
  MeasurementsDoNotMatchThePanel,
  MeasurementValueIsNotDecimal,
  UnknownExam,
} from './errors.ts'
import { startLaboratory, type StartedLaboratory } from './service.ts'
import { translateLaboratoryError } from './http-server.ts'

const environment = localEnvironment()
const connection = openLaboratoryDatabase(environment)
const hub = new ResultNotificationHub()

const dependencies: ReportEmissionDependencies = {
  database: connection.database,
  clock: CountingClock.from('2026-03-01T09:00:00.000Z'),
  reportIds: new SequenceIdFactory('report_number', 'RPT-', 5),
  eventIds: new SequenceIdFactory('event_number', 'EVT-LAB-', 5),
  hub,
}
const requestDependencies = {
  database: connection.database,
  clock: dependencies.clock,
  examIds: new SequenceIdFactory('exam_number', 'EXM-', 5),
  eventIds: dependencies.eventIds,
}

beforeAll(async () => {
  await resetToSeed(environment)
})

afterAll(async () => {
  await connection.database.destroy()
  await resetToSeed(environment)
})

describe('the shallow read — what the fan-out of §7.3 consumes', () => {
  it('lists the exams of a patient, in identifier order, with the report when there is one', async () => {
    await resetToSeed(environment)
    expect(await examsOfPatient(connection.database, 'PAT-0001')).toEqual([
      {
        examId: 'EXM-00001',
        patientId: 'PAT-0001',
        panelCode: 'PNL-0001',
        status: 'resulted',
        requestedOn: '2026-01-03',
        reportId: 'RPT-00001',
      },
      {
        examId: 'EXM-00002',
        patientId: 'PAT-0001',
        panelCode: 'PNL-0002',
        status: 'collected',
        requestedOn: '2026-01-04',
        reportId: null,
      },
    ])
  })

  it('answers a calendar day as text, so the day cannot move with the time zone', async () => {
    // `requested_on` é `date`. Com o parser padrão do `pg` ele viraria um
    // `Date` à meia-noite LOCAL, e uma máquina a oeste de Greenwich leria
    // `2026-01-03` e devolveria `2026-01-02`. Ver `type-parsers.ts`.
    const exams = await examsOfPatient(connection.database, 'PAT-0001')
    expect(typeof exams[0]?.requestedOn).toBe('string')
    expect(exams[0]?.requestedOn).toBe('2026-01-03')
  })

  it('orders explicitly, and the order survives a row the database physically moved', async () => {
    // `ORDER BY` EXPLÍCITO não é zelo: sem ele o Postgres devolve as linhas na
    // ordem FÍSICA, e a ordem física muda quando uma linha é reescrita. Um
    // `UPDATE` cria uma versão nova da tupla, que vai para o fim — e a lista
    // passa a sair ao contrário, num artefato versionado que o CI guarda com
    // `git diff --exit-code`.
    //
    // Este teste existe porque apagar o `.orderBy()` NÃO deixava nada
    // vermelho: num banco recém-semeado a ordem física coincide com a ordem
    // do identificador, e a coincidência passava por asserção.
    await resetToSeed(environment)
    const laboratory = await connectAs('laboratory_app', environment)
    try {
      // O `VACUUM FULL` NÃO É ZELO, É O QUE TORNA ESTE TESTE DETERMINÍSTICO.
      //
      // Sem ele, o `UPDATE` abaixo poderia cair num espaço livre deixado por
      // uma tupla morta de outra execução — e a ordem física passaria a
      // depender de quando o autovacuum rodou pela última vez. Um teste cujo
      // resultado depende disso é intermitente, e este repositório não tem
      // teste intermitente. Compactada a tabela, a versão nova só pode ir
      // para o fim.
      await laboratory.query('VACUUM FULL laboratory.exams')
      // Reescreve a PRIMEIRA linha, que a manda para o fim do heap.
      await laboratory.query(
        "UPDATE laboratory.exams SET requested_on = requested_on WHERE id = 'EXM-00001'",
      )
      // O CONTROLE: sem ordenação, o banco agora devolve ao contrário. É esta
      // linha que prova que a asserção seguinte está medindo alguma coisa.
      const physical = await laboratory.query<{ id: string }>(
        "SELECT id FROM laboratory.exams WHERE patient_id = 'PAT-0001'",
      )
      expect(physical.rows.map((row) => row.id)).toEqual(['EXM-00002', 'EXM-00001'])
    } finally {
      await laboratory.end()
    }
    // E a leitura do serviço continua em ordem de identificador.
    const exams = await examsOfPatient(connection.database, 'PAT-0001')
    expect(exams.map((exam) => exam.examId)).toEqual(['EXM-00001', 'EXM-00002'])
    await resetToSeed(environment)
  })

  it('answers nothing for a patient it never heard of, and null for an unknown exam', async () => {
    expect(await examsOfPatient(connection.database, 'PAT-9999')).toEqual([])
    expect(await examOf(connection.database, 'EXM-99999')).toBeNull()
  })
})

describe('requesting an exam', () => {
  it('allocates the identifier from the sequence, never from a draw', async () => {
    await resetToSeed(environment)
    const first = await requestExam(requestDependencies, {
      patientId: 'PAT-0001',
      panelCode: 'PNL-0001',
      requestedOn: '2026-03-01',
    })
    // O seed deixa a sequência em três exames; o próximo é o quarto.
    expect(first.examId).toBe('EXM-00004')
    expect(first.status).toBe('collected')
    const second = await requestExam(requestDependencies, {
      patientId: 'PAT-0001',
      panelCode: 'PNL-0001',
      requestedOn: '2026-03-01',
    })
    expect(second.examId).toBe('EXM-00005')
  })

  it('refuses a panel that is not in the catalogue, by name and not by constraint', async () => {
    await expect(
      requestExam(requestDependencies, {
        patientId: 'PAT-0001',
        panelCode: 'PNL-9999',
        requestedOn: '2026-03-01',
      }),
    ).rejects.toThrow(UnknownPanel)
  })

  it('refuses anything that is not a calendar day', async () => {
    await expect(
      requestExam(requestDependencies, {
        patientId: 'PAT-0001',
        panelCode: 'PNL-0001',
        requestedOn: '2026-03-01T09:00:00.000Z',
      }),
    ).rejects.toThrow(ContractViolation)
  })
})

describe('the two facts the laboratory publishes, in the same transaction as the effect', () => {
  // ESTE BLOCO NASCEU DE UMA MUTAÇÃO QUE SOBREVIVEU.
  //
  // A mutação era "o Laboratório para de publicar `exam.reported`" — apagar a
  // chamada a `appendToOutbox` e deixar o envelope montado. O extrator do
  // `saga-debuggability` continuou verde, com razão: ele varre o FONTE atrás de
  // `eventType: '<tipo>'`, e o literal continuava lá. E o benchmark da §7.3
  // também continuou verde, porque ele não emite laudo nenhum — o laudo do
  // seed já está no journal.
  //
  // Nada pegava. Este bloco pega, e pelo caminho mais direto que existe: a
  // LINHA NO OUTBOX, lida do banco depois do comando.
  async function outboxRows(): Promise<readonly { event_type: string; payload: Record<string, unknown> }[]> {
    const result = await sql<{ event_type: string; payload: Record<string, unknown> }>`
      SELECT event_type, payload FROM laboratory.outbox ORDER BY sequence
    `.execute(connection.database)
    return result.rows
  }

  it('requesting an exam leaves exam.requested in the outbox', async () => {
    await resetToSeed(environment)
    expect(await outboxRows()).toEqual([])
    const requested = await requestExam(requestDependencies, {
      patientId: 'PAT-0001',
      panelCode: 'PNL-0001',
      requestedOn: '2026-03-01',
    })
    const rows = await outboxRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.event_type).toBe('exam.requested')
    expect(rows[0]?.payload).toEqual({
      examId: requested.examId,
      patientId: 'PAT-0001',
      panelCode: 'PNL-0001',
      requestedOn: '2026-03-01',
    })
    await resetToSeed(environment)
  })

  it('emitting a report leaves exam.reported in the outbox, with the patient in it', async () => {
    // O PACIENTE VIAJA NO PAYLOAD, e não é redundância: a projeção precisa
    // dele para criar a linha, e o Laboratório é quem o tem. É a assimetria
    // que a Farmácia não consegue repetir — ela não sabe o que é um paciente —,
    // e é por isso que a projeção depende da ordem causal do lado de escrita.
    await resetToSeed(environment)
    const outcome = await emitReport(dependencies, {
      examId: 'EXM-00002',
      conclusion: 'Within the synthetic reference range',
      signedBy: 'CRM/MG 100001',
      reportedOn: '2026-03-01',
      measurements: [{ analyteCode: 'ANA-0003', value: '85.000' }],
    })
    const rows = await outboxRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.event_type).toBe('exam.reported')
    expect(rows[0]?.payload).toEqual({
      examId: 'EXM-00002',
      patientId: 'PAT-0001',
      reportId: outcome.reportId,
      reportedOn: '2026-03-01',
    })
    await resetToSeed(environment)
  })

  it('CONTROL: a refused command leaves NOTHING in the outbox', async () => {
    // O outbox é transacional, e isto é o que essa palavra significa: um
    // comando que o domínio recusa não deixa o fato para trás. Sem este
    // controle, "o fato está no outbox" poderia significar "este outbox
    // recebe tudo o que passa por perto".
    await resetToSeed(environment)
    await expect(
      requestExam(requestDependencies, {
        patientId: 'PAT-0001',
        panelCode: 'PNL-9999',
        requestedOn: '2026-03-01',
      }),
    ).rejects.toThrow(UnknownPanel)
    expect(await outboxRows()).toEqual([])
    await resetToSeed(environment)
  })

  it('and the inbox of this service stays empty, because it publishes and does not consume', async () => {
    const inbox = await sql<{ total: string }>`
      SELECT count(*)::text AS total FROM laboratory.inbox
    `.execute(connection.database)
    expect(inbox.rows[0]?.total).toBe('0')
  })
})

describe('emitting the report', () => {
  it('writes the report, the measurements and the new status, in one transaction', async () => {
    await resetToSeed(environment)
    const outcome = await emitReport(dependencies, {
      examId: 'EXM-00002',
      conclusion: 'Within the synthetic reference range',
      signedBy: 'CRM/MG 100001',
      reportedOn: '2026-03-02',
      measurements: [{ analyteCode: 'ANA-0003', value: '84.000' }],
    })
    expect(outcome.reportId).toBe('RPT-00002')
    expect(outcome.patientId).toBe('PAT-0001')
    expect(outcome.panelCode).toBe('PNL-0002')
    expect(outcome.status).toBe('resulted')
    // NINGUÉM ESTAVA OUVINDO, e o número diz isso em vez de omitir.
    expect(outcome.notifiedSubscribers).toBe(0)

    const exam = await examOf(connection.database, 'EXM-00002')
    expect(exam).toMatchObject({ status: 'resulted', reportId: 'RPT-00002' })
  })

  it('refuses the second report of the same exam', async () => {
    await expect(
      emitReport(dependencies, {
        examId: 'EXM-00002',
        conclusion: 'again',
        signedBy: 'CRM/MG 100001',
        reportedOn: '2026-03-02',
        measurements: [{ analyteCode: 'ANA-0003', value: '84.000' }],
      }),
    ).rejects.toThrow(ExamAlreadyReported)
  })

  it('refuses an unknown exam', async () => {
    await expect(
      emitReport(dependencies, {
        examId: 'EXM-99999',
        conclusion: 'nothing',
        signedBy: 'CRM/MG 100001',
        reportedOn: '2026-03-02',
        measurements: [{ analyteCode: 'ANA-0003', value: '1.000' }],
      }),
    ).rejects.toThrow(UnknownExam)
  })

  it('refuses a report that measures the wrong set of analytes, in both directions', async () => {
    await resetToSeed(environment)
    // A MENOS: o painel A pede dois analitos e o laudo traz um.
    await expect(
      emitReport(dependencies, {
        examId: 'EXM-00003',
        conclusion: 'incomplete',
        signedBy: 'CRM/MG 100001',
        reportedOn: '2026-03-02',
        measurements: [{ analyteCode: 'ANA-0001', value: '13.500' }],
      }),
    ).rejects.toThrow(MeasurementsDoNotMatchThePanel)
    // A MAIS: um analito que não é do painel. Um laudo com analito a mais é
    // um laudo de outro exame, e as duas direções são recusas diferentes que
    // a mesma mensagem precisa distinguir.
    await expect(
      emitReport(dependencies, {
        examId: 'EXM-00003',
        conclusion: 'too much',
        signedBy: 'CRM/MG 100001',
        reportedOn: '2026-03-02',
        measurements: [
          { analyteCode: 'ANA-0001', value: '13.500' },
          { analyteCode: 'ANA-0002', value: '7.200' },
          { analyteCode: 'ANA-0003', value: '84.000' },
        ],
      }),
    ).rejects.toThrow(MeasurementsDoNotMatchThePanel)
  })

  it('refuses a measurement that is not a decimal', async () => {
    await expect(
      emitReport(dependencies, {
        examId: 'EXM-00003',
        conclusion: 'bad value',
        signedBy: 'CRM/MG 100001',
        reportedOn: '2026-03-02',
        measurements: [
          { analyteCode: 'ANA-0001', value: 'thirteen' },
          { analyteCode: 'ANA-0002', value: '7.200' },
        ],
      }),
    ).rejects.toThrow(MeasurementValueIsNotDecimal)
  })

  it('leaves the database untouched when it refuses, because the write is one transaction', async () => {
    // O CONTROLE QUE FAZ AS RECUSAS ACIMA SIGNIFICAREM ALGUMA COISA: elas não
    // podem deixar metade do laudo gravado. `EXM-00003` continua `collected` e
    // sem laudo depois de três recusas.
    const exam = await examOf(connection.database, 'EXM-00003')
    expect(exam).toMatchObject({ status: 'collected', reportId: null })
    const client = await connectAs('laboratory_app', environment)
    try {
      const reports = await client.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM laboratory.reports',
      )
      expect(reports.rows[0]?.count).toBe('1')
    } finally {
      await client.end()
    }
  })
})

describe('the boundary: the database refuses what the architecture says it refuses', () => {
  it('denies the laboratory role every other schema, with SQLSTATE 42501', async () => {
    const laboratory = await connectAs('laboratory_app', environment)
    try {
      for (const statement of [
        'SELECT id FROM ehr.prescriptions',
        'SELECT medication_id FROM pharmacy.stock_items',
        'SELECT saga_id FROM saga.saga_log',
      ]) {
        const code = await refusalCodeOf(laboratory, statement)
        expect(code, statement).toBe('42501')
      }
      // CONTROLE: o próprio schema responde. Sem ele, as três negações acima
      // seriam compatíveis com "este role não consegue consultar nada".
      const own = await laboratory.query<{ id: string }>(
        'SELECT id FROM laboratory.exams ORDER BY id',
      )
      expect(own.rows.length).toBeGreaterThan(0)
    } finally {
      await laboratory.end()
    }
  })

  it('denies the other services the laboratory schema, with the same code', async () => {
    // A negação é simétrica, e é por isso que o `JOIN` do benchmark é recusado
    // quando `ehr_app` tenta alcançar os exames.
    for (const role of ['ehr_app', 'pharmacy_app'] as const) {
      const client = await connectAs(role, environment)
      try {
        expect(await refusalCodeOf(client, 'SELECT id FROM laboratory.exams'), role).toBe('42501')
      } finally {
        await client.end()
      }
    }
  })

  it('refuses a status the contract does not know, with the CHECK and not with the application', async () => {
    // Três declarações do mesmo conjunto: o `enum` do SDL, `EXAM_STATUSES` e o
    // `CHECK` da migration. Esta é a terceira, e ela não negocia.
    const laboratory = await connectAs('laboratory_app', environment)
    try {
      expect(
        await refusalCodeOf(
          laboratory,
          "UPDATE laboratory.exams SET status = 'lost' WHERE id = 'EXM-00003'",
        ),
      ).toBe('23514')
    } finally {
      await laboratory.end()
    }
  })

  it('refuses a second report for the same exam at the database, not only at the service', async () => {
    const laboratory = await connectAs('laboratory_app', environment)
    try {
      expect(
        await refusalCodeOf(
          laboratory,
          `INSERT INTO laboratory.reports (id, exam_id, conclusion, signed_by, reported_on, recorded_at)
           VALUES ('RPT-09999', 'EXM-00001', 'duplicate', 'CRM/MG 100001', '2026-03-02',
                   '2026-03-02T00:00:00.000Z')`,
        ),
      ).toBe('23505')
    } finally {
      await laboratory.end()
    }
  })
})

describe('the process comes up with its three surfaces', () => {
  let started: StartedLaboratory

  beforeAll(async () => {
    await resetToSeed(environment)
    started = await startLaboratory(
      {
        ...environment,
        LABORATORY_HTTP_PORT: '0',
        LABORATORY_GRAPHQL_PORT: '0',
        LABORATORY_WS_PORT: '0',
      },
      { clock: CountingClock.from('2026-03-01T09:00:00.000Z') },
    )
  })

  afterAll(async () => {
    await started.stop()
    await resetToSeed(environment)
  })

  it('binds three different ports, and the REST one answers health', async () => {
    const ports = [started.httpPort, started.graphqlPort, started.notificationPort]
    expect(new Set(ports).size).toBe(3)
    expect(ports.every((port) => port > 0)).toBe(true)
    const response = await fetch(`http://127.0.0.1:${started.httpPort}/health`)
    expect(await response.json()).toEqual({ service: 'laboratory', status: 'up' })
  })

  it('serves the shallow read that the fan-out calls, keyed by PATIENT', async () => {
    // A ASSIMETRIA QUE A TERCEIRA COLUNA DO BENCHMARK PUBLICA: o Laboratório
    // aceita um identificador de paciente e a Farmácia não. É por isso que a
    // chamada a ele não espera a resposta do Prontuário.
    const response = await fetch(
      `http://127.0.0.1:${started.httpPort}/patients/PAT-0001/exams`,
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      exams: await examsOfPatient(connection.database, 'PAT-0001'),
    })
  })

  it('takes the two commands over REST, and the second one notifies', async () => {
    const requested = await post(`http://127.0.0.1:${started.httpPort}/exams`, {
      patientId: 'PAT-0002',
      panelCode: 'PNL-0002',
      requestedOn: '2026-03-01',
    })
    expect(requested.status).toBe(201)
    const examId = (requested.body as { examId: string }).examId

    const reported = await post(
      `http://127.0.0.1:${started.httpPort}/exams/${examId}/report`,
      {
        conclusion: 'Within the synthetic reference range',
        signedBy: 'CRM/MG 100001',
        reportedOn: '2026-03-02',
        measurements: [{ analyteCode: 'ANA-0003', value: '84.000' }],
      },
    )
    expect(reported.status).toBe(201)
    expect(reported.body).toMatchObject({ examId, status: 'resulted', notifiedSubscribers: 0 })
  })

  it('translates each refusal to its own status code', async () => {
    const unknown = await fetch(`http://127.0.0.1:${started.httpPort}/exams/EXM-99999`)
    expect(unknown.status).toBe(404)

    const malformed = await post(`http://127.0.0.1:${started.httpPort}/exams`, { patientId: 1 })
    expect(malformed.status).toBe(400)

    // E a tabela de tradução, conferida sem rede: um erro que o serviço não
    // conhece cai no 500 genérico em vez de virar um 200 silencioso.
    expect(translateLaboratoryError(new Error('something else'))).toBeNull()
    expect(translateLaboratoryError(new UnknownExam('EXM-1'))?.status).toBe(404)
    expect(translateLaboratoryError(new ExamAlreadyReported('EXM-1', 'RPT-1'))?.status).toBe(409)
  })
})

/**
 * O SQLSTATE de uma instrução que TEM de ser recusada.
 *
 * Ela lança quando a instrução passa: um teste de negação que seguisse em
 * frente quando a negação não acontece seria verde sobre a fronteira aberta.
 */
async function refusalCodeOf(
  client: { query(text: string): Promise<unknown> },
  statement: string,
): Promise<string> {
  try {
    await client.query(statement)
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (typeof code !== 'string') throw error
    return code
  }
  throw new Error(`"${statement}" was accepted, and this test exists because it must not be`)
}

async function post(
  url: string,
  body: unknown,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as unknown }
}
