// A superfície pública do pacote de segurança.
//
// A decisão D5 do plano o faz um PACOTE e não um middleware do gateway: "a
// mesma função de política decide para REST, gRPC, GraphQL e WebSocket;
// nenhum transporte escreve a sua própria regra". Um middleware mora no
// processo que o hospeda; um pacote pode ser consumido pelos quatro pontos de
// aplicação sem que nenhum deles seja o dono da regra.
//
// O QUE NÃO SAI POR AQUI: o emissor local e o par de chaves de teste. Eles
// vivem em `@hospital/security/testing`, e o corte é o que permite ao
// `dependency-cruiser` proibir que código de produção os alcance. Ver o
// comentário no topo daquele índice.
export {
  rolesFrom,
  subjectFrom,
  ClaimsRefused,
  type Subject,
} from './src/claims.ts'
export {
  ACTIONS,
  RELATIONS,
  RESOURCES,
  ROLES,
  isRole,
  resourceLabel,
  type Action,
  type Relation,
  type Resource,
  type ResourceReference,
  type Role,
} from './src/resources.ts'
export {
  decide,
  decideForRole,
  denialPolicyName,
  relationOf,
  POLICY_RULES,
  TRANSPORTS,
  type AuthorizationRequest,
  type Decision,
  type PolicyRule,
  type Transport,
} from './src/policy.ts'
export {
  parseKeySet,
  publicKeyFrom,
  JwksUnavailable,
  RemoteKeySet,
  StaticKeySet,
  UnknownSigningKey,
  type JsonWebKey,
  type JsonWebKeySet,
  type KeySource,
  type RemoteKeySetOptions,
} from './src/jwks.ts'
export {
  audienceMatches,
  decodeSegment,
  secretsMatch,
  tokenFingerprint,
  verifyAccessToken,
  ACCEPTED_ALGORITHM,
  REFUSAL_REASONS,
  TokenRefused,
  type RefusalReason,
  type VerificationOptions,
  type VerifiedToken,
} from './src/jwt.ts'
export {
  ACCESS_LOG_INSERT,
  AuditWriteFailed,
  FailingAuditTrail,
  PostgresAuditTrail,
  RecordingAuditTrail,
  type AccessRecord,
  type AuditTrail,
  type SqlQuerying,
} from './src/audit.ts'
export {
  certificateFileOf,
  keyFileOf,
  readCertificateAuthority,
  readTlsMaterial,
  schemeFor,
  CA_CERTIFICATE_FILE,
  CA_KEY_FILE,
  TLS_DIRECTORY_VARIABLE,
  TLS_SUBJECTS,
  TlsMaterialMissing,
  type TlsMaterial,
  type TlsSubject,
} from './src/tls.ts'
export {
  expectedFiles,
  generateTlsMaterial,
  materialIsComplete,
  subjectAlternativeNamesOf,
  OpenSslMissing,
  type GenerationReport,
} from './src/certificates.ts'
export type { Environment } from './src/environment.ts'
