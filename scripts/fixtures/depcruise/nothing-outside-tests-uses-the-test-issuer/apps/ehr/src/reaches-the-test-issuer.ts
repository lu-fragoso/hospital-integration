// FIXTURE NEGATIVA — ela EXISTE para derrubar
// `nothing-outside-tests-uses-the-test-issuer`.
//
// Código de produção alcançando a chave de fixture do emissor local é como as
// duas raízes de confiança viram uma: o gateway passaria a aceitar, no
// compose, tokens que a suíte assina. O plano da Fase 3 manda o CI falhar
// nisto, e é esta fixture que prova que ele falha.
import { TEST_KEY_A } from '../../../packages/security/testing/keys.ts'

export const reached = TEST_KEY_A
