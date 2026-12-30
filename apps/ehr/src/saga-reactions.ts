// A FILA DO PRONTUÁRIO E O NOME DO CONSUMIDOR DELA.
//
// A tabela de reações mora em `packages/saga/choreography/ehr-reactions.ts`,
// junto com os passos que ela aciona. O que é do serviço é ONDE a fila dele
// fica, e isso é este arquivo.
//
// ESTA FILA SUBSTITUI `ehr.prescription-flow` DA FASE 1, e a substituição é o
// ponto da fase. Aquela fila recebia `prescription.created` E
// `dispensation.confirmed`, e o handler dela emitia os DOIS comandos da
// Farmácia em sequência: a ordem da saga morava dentro do Prontuário. Agora o
// Prontuário só reage ao que diz respeito ao DESFECHO da receita, e quem
// reserva e dispensa é a Farmácia reagindo por conta própria.
//
// O NOME MUDOU TAMBÉM POR UMA RAZÃO MECÂNICA: uma fila declarada com
// `x-dead-letter-exchange` não pode ser redeclarada por cima de uma que não
// tinha o argumento — o broker recusa com `PRECONDITION_FAILED`.
import { topologyPrefixOf, type BrokerEnvironment } from '@hospital/messaging'

export const EHR_SAGA_QUEUE_BASE = 'ehr.saga-reactions'

export const EHR_SAGA_CONSUMER = 'ehr.saga-reactions'

export function ehrSagaQueue(environment: BrokerEnvironment): string {
  return `${topologyPrefixOf(environment)}${EHR_SAGA_QUEUE_BASE}`
}
