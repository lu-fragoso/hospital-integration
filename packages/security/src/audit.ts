// A TRILHA DE AUDITORIA DE LEITURA — e as duas palavras que importam são
// "de leitura" e "fail-closed".
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE DE LEITURA, e por que isso é uma armadilha com nome.
//
// A oitava armadilha do plano: "trilha de auditoria que registra tudo menos o
// que importa — grava escritas, não grava leituras, e a §7.5 pede justamente
// 'quem acessou qual prontuário e quando', que é LEITURA". Uma trilha de
// escrita sai de graça de qualquer `INSERT` com `recorded_at`; uma trilha de
// leitura exige um lugar por onde as leituras passem. Esse lugar é o gateway,
// e é por isso que `audit.access_log` ficou VAZIA desde a Fase 0 até esta.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE SÍNCRONA E FAIL-CLOSED.
//
// A escrita acontece ANTES da resposta, e se ela falhar a requisição CAI. Não
// há fila, não há "melhor esforço", não há `void record(...)`. Para dado de
// saúde a escolha certa é essa: uma leitura de prontuário que não pôde ser
// registrada é uma leitura que não deve acontecer. O custo está declarado — o
// banco de auditoria é um ponto de falha do caminho de leitura, e ele é o
// MESMO banco dos serviços, o que torna o domínio de falha compartilhado do
// ADR-003 ainda mais caro do que a Fase 0 registrou.
//
// A alternativa — registrar depois, sem bloquear — tem um modo de falha que
// nenhum teste pega: tudo funciona, as leituras acontecem, e a trilha tem
// buracos que só aparecem numa auditoria de verdade, meses depois.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE NÃO ENTRA NA TRILHA.
//
// O token, nunca. O corpo da resposta, nunca. O `occurred_at` vem do relógio
// REAL do banco (`DEFAULT now()`), e é a exceção de determinismo que a Fase 0
// declarou: nenhum campo de auditoria entra em artefato versionado, e toda
// asserção sobre a trilha é de ESTRUTURA e CONTAGEM, nunca de valor temporal.
import type { Action, Resource } from './resources.ts'
import type { Transport } from './policy.ts'

/** Uma linha da trilha, como o gateway a escreve. */
export interface AccessRecord {
  /** O `sub` do token. Nunca o token. */
  readonly subject: string
  readonly resource: Resource
  /** A INSTÂNCIA. Sem ela, "quem acessou qual prontuário" responde só a primeira metade. */
  readonly resourceId: string
  readonly action: Action
  readonly transport: Transport
  readonly policy: string
  readonly decision: 'allow' | 'deny'
}

export class AuditWriteFailed extends Error {
  constructor(cause: unknown) {
    super(
      'the access could not be written to the audit trail, so it was refused. This is ' +
        'fail-closed by decision: for health data, a read that cannot be recorded is a read ' +
        `that must not happen. Cause: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
    this.name = 'AuditWriteFailed'
  }
}

/** Para onde uma linha de auditoria vai. Um método, como `NotificationSink`. */
export interface AuditTrail {
  record(entry: AccessRecord): Promise<void>
}

/**
 * O executor mínimo. Um `pg.Pool` o satisfaz, e nada aqui importa `pg`: o
 * pacote de segurança não abre conexão, não conhece role e não sabe em que
 * schema a tabela está — quem sabe é o `search_path` de `gateway_app`.
 */
export interface SqlQuerying {
  query(text: string, values: readonly unknown[]): Promise<unknown>
}

/**
 * O `INSERT`, como texto e num lugar só.
 *
 * Sem schema qualificado: `gateway_app` tem `search_path = audit, public`, e é
 * o mesmo mecanismo pelo qual `packages/messaging` escreve no outbox dos dois
 * serviços sem saber em qual schema está.
 */
export const ACCESS_LOG_INSERT = `INSERT INTO access_log
  (subject, resource, resource_id, action, transport, policy, decision)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`

export class PostgresAuditTrail implements AuditTrail {
  constructor(private readonly executor: SqlQuerying) {}

  async record(entry: AccessRecord): Promise<void> {
    try {
      await this.executor.query(ACCESS_LOG_INSERT, [
        entry.subject,
        entry.resource,
        entry.resourceId,
        entry.action,
        entry.transport,
        entry.policy,
        entry.decision,
      ])
    } catch (error) {
      throw new AuditWriteFailed(error)
    }
  }
}

/**
 * A trilha em memória, para os testes que não são sobre o banco.
 *
 * Ela NÃO substitui a de Postgres em nenhum teste de auditoria: o que prova
 * append-only é o `REVOKE` do banco, e o que prova fail-closed é a trilha que
 * falha de verdade. Esta existe para os testes de política, em que a trilha é
 * ruído.
 */
export class RecordingAuditTrail implements AuditTrail {
  readonly entries: AccessRecord[] = []

  async record(entry: AccessRecord): Promise<void> {
    this.entries.push(entry)
  }
}

/**
 * A trilha que SEMPRE falha. É com ela que o caminho fail-closed é exercitado:
 * sem uma trilha que recusa, "a requisição cai se a auditoria falhar" é uma
 * frase sobre um caminho que nunca roda.
 */
export class FailingAuditTrail implements AuditTrail {
  constructor(private readonly reason = 'the audit database is unreachable') {}

  async record(): Promise<void> {
    throw new AuditWriteFailed(new Error(this.reason))
  }
}
