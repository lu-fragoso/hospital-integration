// A VALIDAÇÃO DE TOKEN — RS256 contra JWKS, e este é o caminho de produção.
//
// A §8 do spec adiou autenticação de DOIS repositórios para este. Então aqui
// ela não pode ser decorativa, e "não decorativa" tem um significado preciso:
// cada forma conhecida de um verificador de JWT ser contornado tem um teste
// que a constrói e assere a recusa, pelo CÓDIGO da recusa e nunca pela
// mensagem.
//
// ───────────────────────────────────────────────────────────────────────────
// O ALGORITMO É DECIDIDO AQUI, NUNCA PELO TOKEN — e esta é a linha que separa
// um verificador de um enfeite.
//
// As duas formas clássicas de atravessar um verificador ingênuo são a MESMA
// falha: deixar o cabeçalho do token escolher como ele é conferido.
//
//   `alg: "none"`  — o token diz que não tem assinatura, e a biblioteca que
//                    obedece devolve as reivindicações sem conferir nada.
//   `alg: "HS256"` — o token diz que é simétrico, e a biblioteca confere HMAC
//                    usando a CHAVE PÚBLICA como segredo. A chave pública é
//                    pública: quem quiser forja o token inteiro.
//
// Por isso `RS256` é comparado como literal ANTES de qualquer outra coisa, e o
// `kid` só é resolvido depois. As duas recusas têm o mesmo código
// (`unsupported_algorithm`) porque são o mesmo defeito, e os dois testes
// constroem o token de verdade em vez de simular a chamada.
//
// SEM TOLERÂNCIA DE RELÓGIO. Verificadores costumam aceitar alguns segundos de
// folga em `exp` e `nbf` para absorver relógios dessincronizados. Aqui não há:
// o relógio é INJETADO, a suíte usa um contador, e uma folga faria o teste de
// expiração depender de qual lado do limite o contador caiu. O custo está
// declarado — em produção, relógios dessincronizados entre o emissor e o
// gateway produziriam recusas —, e o gatilho para introduzir folga é um
// emissor fora do mesmo host.
import { createHash, timingSafeEqual, verify as verifySignature } from 'node:crypto'
import type { Clock } from '@hospital/messaging'
import { UnknownSigningKey, type KeySource } from './jwks.ts'

/** O único algoritmo que esta plataforma aceita. Literal, e comparado como literal. */
export const ACCEPTED_ALGORITHM = 'RS256'

/**
 * Os motivos de recusa, como CÓDIGO.
 *
 * Os testes asserem o código, nunca a frase: mensagem muda com redação, e um
 * teste que assere mensagem fica vermelho numa melhoria de texto e verde numa
 * troca de comportamento. É a mesma regra pela qual o teste de permissão do
 * Postgres assere `42501`.
 */
export const REFUSAL_REASONS = [
  'malformed',
  'unsupported_algorithm',
  'missing_kid',
  'unknown_key',
  'invalid_signature',
  'expired',
  'not_yet_valid',
  'wrong_issuer',
  'wrong_audience',
  'missing_claim',
] as const

export type RefusalReason = (typeof REFUSAL_REASONS)[number]

export class TokenRefused extends Error {
  constructor(
    readonly reason: RefusalReason,
    message: string,
  ) {
    super(message)
    this.name = 'TokenRefused'
  }
}

/**
 * Decodificação base64url ESTRITA.
 *
 * `Buffer.from(x, 'base64')` é tolerante: ele ignora caracteres fora do
 * alfabeto em vez de recusar. Um token com lixo no meio seria decodificado
 * como se nada houvesse, e dois textos diferentes poderiam produzir o mesmo
 * cabeçalho — o que torna possível um token que passa pela validação e carrega
 * outro conteúdo para quem o lê de outro jeito. A conferência explícita do
 * alfabeto fecha isso.
 */
const BASE64URL = /^[A-Za-z0-9_-]*$/

export function decodeSegment(segment: string, what: string): Buffer {
  if (!BASE64URL.test(segment)) {
    throw new TokenRefused('malformed', `the ${what} of the token is not base64url`)
  }
  return Buffer.from(segment, 'base64url')
}

function decodeJson(segment: string, what: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(decodeSegment(segment, what).toString('utf8')) as unknown
  } catch {
    throw new TokenRefused('malformed', `the ${what} of the token is not JSON`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TokenRefused('malformed', `the ${what} of the token is not a JSON object`)
  }
  return parsed as Record<string, unknown>
}

export interface VerificationOptions {
  readonly keys: KeySource
  readonly issuer: string
  readonly audience: string
  readonly clock: Clock
}

export interface VerifiedToken {
  readonly kid: string
  readonly claims: Readonly<Record<string, unknown>>
}

function requireNumber(
  claims: Record<string, unknown>,
  name: string,
  reason: RefusalReason,
): number {
  const value = claims[name]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TokenRefused(reason, `the token has no usable "${name}" claim`)
  }
  return value
}

/**
 * `aud` pode ser texto ou lista — é o que o RFC 7519 diz, e o Keycloak usa as
 * duas formas conforme o cliente. As duas são aceitas; o que NÃO é aceito é a
 * ausência, porque um token sem destinatário é um token que vale em qualquer
 * lugar.
 */
export function audienceMatches(claim: unknown, expected: string): boolean {
  if (typeof claim === 'string') return claim === expected
  if (Array.isArray(claim)) return claim.some((entry) => entry === expected)
  return false
}

export async function verifyAccessToken(
  token: string,
  options: VerificationOptions,
): Promise<VerifiedToken> {
  const parts = token.split('.')
  if (parts.length !== 3) {
    throw new TokenRefused('malformed', `a JWS has three segments and this one has ${parts.length}`)
  }
  const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string]

  const header = decodeJson(headerSegment, 'header')

  // ─── A LINHA QUE IMPORTA. Ver o cabeçalho deste arquivo. ──────────────────
  if (header['alg'] !== ACCEPTED_ALGORITHM) {
    throw new TokenRefused(
      'unsupported_algorithm',
      `this platform verifies ${ACCEPTED_ALGORITHM} and the token declares ` +
        `"${String(header['alg'])}". The algorithm is decided by the verifier, never by the token.`,
    )
  }

  const kid = header['kid']
  if (typeof kid !== 'string' || kid.length === 0) {
    throw new TokenRefused('missing_kid', 'the token header has no "kid", so no key can be chosen')
  }

  let key
  try {
    key = await options.keys.keyFor(kid)
  } catch (error) {
    if (error instanceof UnknownSigningKey) {
      throw new TokenRefused('unknown_key', error.message)
    }
    throw error
  }

  const signed = Buffer.from(`${headerSegment}.${payloadSegment}`, 'ascii')
  const signature = decodeSegment(signatureSegment, 'signature')
  if (!verifySignature('sha256', signed, key, signature)) {
    throw new TokenRefused('invalid_signature', 'the signature does not match the signed input')
  }

  const claims = decodeJson(payloadSegment, 'payload')

  if (claims['iss'] !== options.issuer) {
    throw new TokenRefused(
      'wrong_issuer',
      `the token was issued by "${String(claims['iss'])}" and this gateway trusts "${options.issuer}"`,
    )
  }
  if (!audienceMatches(claims['aud'], options.audience)) {
    throw new TokenRefused(
      'wrong_audience',
      `the token is addressed to "${JSON.stringify(claims['aud'])}" and not to "${options.audience}"`,
    )
  }

  // O instante vem do relógio INJETADO, em segundos, como `exp` e `nbf` são
  // definidos. `Math.floor` e não `round`: arredondar para cima faria um token
  // aceitar meio segundo depois de expirado.
  const now = Math.floor(options.clock.now().getTime() / 1000)
  const expiresAt = requireNumber(claims, 'exp', 'expired')
  if (now >= expiresAt) {
    throw new TokenRefused('expired', `the token expired at ${expiresAt} and it is now ${now}`)
  }
  const notBefore = claims['nbf']
  if (notBefore !== undefined) {
    if (typeof notBefore !== 'number' || !Number.isFinite(notBefore)) {
      throw new TokenRefused('malformed', 'the "nbf" claim is present and is not a number')
    }
    if (now < notBefore) {
      throw new TokenRefused(
        'not_yet_valid',
        `the token is not valid before ${notBefore} and it is now ${now}`,
      )
    }
  }
  if (typeof claims['sub'] !== 'string' || claims['sub'].length === 0) {
    throw new TokenRefused('missing_claim', 'the token has no "sub"')
  }

  return { kid, claims }
}

/**
 * A impressão digital de um token, para a trilha de auditoria.
 *
 * O TOKEN NUNCA É REGISTRADO. Uma trilha que guardasse o token guardaria uma
 * credencial utilizável, e uma trilha de auditoria é precisamente o lugar
 * menos indicado para isso. O que vai para o log é o SHA-256 truncado, que
 * serve para correlacionar duas requisições da mesma sessão e não serve para
 * se passar por ninguém.
 */
export function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Comparação de tempo constante para segredos curtos. Usada pelo cabeçalho de
 * serviço interno; nunca por assinatura, que `crypto.verify` já trata.
 */
export function secretsMatch(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}
