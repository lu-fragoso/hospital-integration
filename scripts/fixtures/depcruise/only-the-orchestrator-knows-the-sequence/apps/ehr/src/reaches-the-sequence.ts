// FIXTURE NEGATIVA de `only-the-orchestrator-knows-the-sequence`.
//
// Um serviço importando a sequência da saga. Se este arquivo NÃO derrubar a
// regra, a regra não proíbe nada — e um serviço que conhece a ordem inteira
// faz da coreografia uma orquestração com outro nome.
import { FORWARD_STEPS } from '../../../packages/saga/orchestration/sequence.ts'

export const stepCount = FORWARD_STEPS.length
