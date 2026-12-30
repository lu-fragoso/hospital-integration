// FIXTURE NEGATIVA de `compensation-specs-do-not-use-the-in-process-bus`.
//
// Um spec de compensação alcançando o barramento em processo. Se este arquivo
// NÃO derrubar a regra, a proibição da decisão D4 do plano é um comentário — e
// a compensação poderia ser 'provada' por chamadas de função em processo.
import { InProcessBus } from '../../messaging/in-process/index.ts'

export const bus = new InProcessBus()
