// A FILA DA FARMÁCIA E O NOME DO CONSUMIDOR DELA.
//
// A tabela de reações em si mora em `packages/saga/choreography/pharmacy-reactions.ts`,
// junto com os passos que ela aciona — ela é parte da saga, não do serviço. O
// que é do serviço é ONDE a fila dele fica, e isso é este arquivo.
//
// O NOME BASE MUDOU DE FASE. A Fase 1 tinha `ehr.prescription-flow`, uma fila
// no Prontuário por onde passava a sequência inteira. Ela não existe mais: a
// sequência saiu do Prontuário, e cada serviço passou a ter a sua fila com as
// reações DELE. O nome novo não é cosmético — uma fila declarada com
// `x-dead-letter-exchange` não pode ser redeclarada por cima de uma que não
// tinha o argumento, e o broker recusaria com `PRECONDITION_FAILED`.
//
// O PREFIXO vem do ambiente e nomeia também o exchange, de modo que a
// instância do compose e a que a suíte sobe sejam dois sistemas isolados.
import { topologyPrefixOf, type BrokerEnvironment } from '@hospital/messaging'

export const PHARMACY_SAGA_QUEUE_BASE = 'pharmacy.saga-reactions'

export const PHARMACY_SAGA_CONSUMER = 'pharmacy.saga-reactions'

export function pharmacySagaQueue(environment: BrokerEnvironment): string {
  return `${topologyPrefixOf(environment)}${PHARMACY_SAGA_QUEUE_BASE}`
}
