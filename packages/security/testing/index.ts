// A SUPERFÍCIE DE TESTE DO PACOTE DE SEGURANÇA — e ela é um SUBCAMINHO, não
// parte do índice.
//
// `@hospital/security` dá a validação de token, a política e a trilha de
// auditoria. `@hospital/security/testing` dá o emissor local, o par de chaves
// de fixture e os atores da matriz. A separação é a mesma que
// `@hospital/messaging/in-process` e `@hospital/saga/orchestration` já usam, e
// pelo mesmo motivo: com os dois no mesmo índice, uma regra de alcançabilidade
// do `dependency-cruiser` não teria onde cortar — qualquer `import` do pacote
// ALCANÇARIA a chave privada de teste por um barril, e a regra ficaria
// vermelha sobre código legítimo.
//
// Com o corte, a regra `nothing-outside-tests-uses-the-test-issuer` é
// verdadeira sobre o código real e continua vermelha sobre a fixture negativa.
export {
  jwkOf,
  keySetOf,
  mintToken,
  mintUnsignedToken,
  startLocalIssuer,
  GATEWAY_AUDIENCE,
  JWKS_PATH,
  LOCAL_ISSUER,
  type LocalIssuer,
  type SigningOptions,
  type TokenRequest,
} from './issuer.ts'
export { PUBLISHED_TEST_KEYS, TEST_KEY_A, TEST_KEY_B, TEST_KEY_X, type TestKeyPair } from './keys.ts'
export {
  ACTORS,
  OTHER_PATIENT,
  PATIENT_HIMSELF,
  PATIENT_NOT_UNDER_CARE,
  PATIENT_UNDER_CARE,
  PHARMACIST,
  PHYSICIAN_WITH_CARE,
  PHYSICIAN_WITHOUT_CARE,
  STRANGER,
  type Actor,
} from './actors.ts'
