// AS DUAS FORMAS DE UM PASSO FALHAR, e por que confundi-las estraga a medição.
//
// **RECUSA (`StepRefused`)** — a regra do serviço disse não. Estoque
// insuficiente, paciente alérgico, reserva já consumida. Tentar de novo dá o
// mesmo resultado, sempre: o estado do mundo não mudou entre uma tentativa e a
// seguinte. Repetir seria gastar três entradas de log e três idas à rede para
// chegar à mesma recusa, e o log de uma saga passaria a dizer que houve uma
// falha intermitente onde houve uma decisão.
//
// **FALHA DE TRANSPORTE (qualquer outra)** — a chamada não chegou, ou não
// voltou. `UNAVAILABLE`, conexão recusada, mensagem rejeitada no limite. Essa
// é a que se tenta de novo, `MAXIMUM_ATTEMPTS` vezes, sem espera.
//
// O INJETOR DE FALHA PRODUZ A SEGUNDA, de propósito: o plano manda que ele
// falhe "como a rede falharia". Um injetor que produzisse recusa estaria
// testando o caminho de recusa do domínio por um caminho falso, e o caminho
// que ele alega exercitar — "derrubar uma chamada que, no caminho feliz,
// funciona" — ficaria sem exercício.
//
// A CONSEQUÊNCIA VISÍVEL, e ela é evidência: no log de uma saga, uma recusa de
// domínio deixa UMA entrada `failed`, e uma falha injetada deixa TRÊS. Os dois
// cenários não podem ser confundidos lendo o log, que é precisamente o que
// `benchmark/saga-debuggability/` vai contar.
import type { StepName } from './context.ts'

export class StepRefused extends Error {
  constructor(
    readonly step: StepName,
    readonly detail: string,
  ) {
    super(`${step} was refused: ${detail}`)
    this.name = 'StepRefused'
  }
}

/**
 * Uma falha que vale tentar de novo.
 *
 * O padrão é SIM, e a razão é a mais chata possível: um erro desconhecido pode
 * ser transporte, e desistir dele na primeira tentativa transformaria um
 * soluço de rede numa saga compensada. O custo de errar para este lado é três
 * tentativas; para o outro, é uma prescrição cancelada sem motivo.
 */
export function isRetryable(error: unknown): boolean {
  return !(error instanceof StepRefused)
}
