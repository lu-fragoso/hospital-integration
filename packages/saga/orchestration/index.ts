// A PORTA DE ENTRADA DA ORQUESTRAÇÃO — e ela é um subcaminho do pacote, não o
// índice principal.
//
// `@hospital/saga` dá os passos, as portas, o log e a coreografia a quem
// quiser. `@hospital/saga/orchestration` dá a SEQUÊNCIA e o MEDIADOR, e quem
// importar este arquivo passa a conhecer a ordem inteira dos quatro passos e
// das três compensações.
//
// É por isso que a regra `only-the-orchestrator-knows-the-sequence` do
// `dependency-cruiser` é escrita sobre o DIRETÓRIO e por alcançabilidade:
// nenhum serviço — nem por import direto, nem por um barril no meio do
// caminho — pode chegar aqui. O único consumidor permitido é
// `apps/orchestrator`, que é o processo cujo trabalho É conhecer a ordem.
export {
  compensationFor,
  compensationPlanFor,
  FORWARD_STEPS,
} from './sequence.ts'
export {
  SagaMediator,
  ORCHESTRATION_PAYLOAD_VERSION,
  type MediatorDependencies,
  type MediatorReport,
} from './mediator.ts'
