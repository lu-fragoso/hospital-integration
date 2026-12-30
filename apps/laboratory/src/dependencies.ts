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
  readonly hub: ResultNotificationHub
}
