// O SCHEMA DO MEDIADOR, como tipo.
//
// Ele tem UMA tabela de domínio — o log de saga — e um outbox. E tem um role
// próprio, `saga_app`, que não alcança `ehr` nem `pharmacy`: o mediador fala
// com os serviços por REST e por gRPC, nunca por banco. Um orquestrador com
// acesso de leitura aos schemas dos serviços seria a quinta armadilha do plano
// ("a saga que não distribui nada") entrando por um caminho que ninguém olha.
//
// `saga_log` E `outbox` NÃO APARECEM COMO TABELA TIPADA aqui, pela mesma razão
// que `outbox` e `inbox` não aparecem nos outros dois serviços: quem escreve
// nelas é `packages/saga` e `packages/messaging`, com `sql` cru e nome não
// qualificado, resolvido pelo `search_path` do role. Duas descrições da mesma
// tabela é como elas divergem.
//
// O TIPO DO BANCO FICA ENTÃO SEM TABELA NENHUMA, e isso é literalmente
// verdade: nenhuma consulta deste processo usa o construtor tipado. O
// `Kysely<OrchestrationDatabase>` existe para dar TRANSAÇÃO — que é o que
// `giveUp` do mediador precisa para gravar `compensation_failed` e a linha da
// DLQ juntas.
import { Kysely } from 'kysely'
import { databaseFor, poolAs, type Environment } from '@hospital/persistence'
import type { Pool } from 'pg'

// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface OrchestrationDatabase {}

export interface OrchestrationConnection {
  readonly pool: Pool
  readonly database: Kysely<OrchestrationDatabase>
}

export function openOrchestrationDatabase(environment: Environment): OrchestrationConnection {
  const pool = poolAs('saga_app', environment)
  return { pool, database: databaseFor<OrchestrationDatabase>('saga_app', pool, environment) }
}
