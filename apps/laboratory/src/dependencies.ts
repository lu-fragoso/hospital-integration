// O QUE O LABORATÓRIO PRECISA PARA ESCREVER — num lugar só.
//
// Dois comandos (`requestExam` e `emitReport`) e duas superfícies de leitura
// compartilham estas dependências, e cada comando declara o SUBCONJUNTO que
// ele usa. É por isso que `requestExam` não vê o hub de notificação: ele não
// notifica ninguém, e uma função que recebe o que não usa é uma função que um
// dia vai usar.
import type { Kysely } from 'kysely'
import type { Clock, IdFactory } from '@hospital/messaging'
import type { LaboratoryDatabase } from './database.ts'
import type { ResultNotificationHub } from './notifications.ts'

export interface LaboratoryDependencies {
  readonly database: Kysely<LaboratoryDatabase>
  readonly clock: Clock
  readonly examIds: IdFactory
  readonly reportIds: IdFactory
  /**
   * A fábrica de identificador de EVENTO, da Fase 4.
   *
   * Ela chegou com o outbox: os dois comandos gravam um fato no outbox dentro
   * da MESMA transação do efeito, e o identificador dele vem de uma sequência
   * — `laboratory.event_number` —, nunca de sorteio. É a mesma forma dos
   * outros dois serviços, e é o que mantém `benchmark/patient-history/results.json`
   * regenerando byte a byte.
   */
  readonly eventIds: IdFactory
  readonly hub: ResultNotificationHub
}
