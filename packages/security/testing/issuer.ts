// O EMISSOR LOCAL — o que a suíte usa no lugar do Keycloak, e por quê.
//
// A §7.5 do plano divide a segurança em "construído e sério" e "demonstração
// declarada". O emissor está do lado da demonstração **pela decisão de tirar o
// Keycloak do caminho de teste**, e a divisão só é honesta por causa de uma
// propriedade: o código do gateway é IDÊNTICO nos dois casos. Ele recebe uma
// URL de JWKS, um `iss` e um `aud`. Nada mais.
//
// E a divisão só não é um buraco por causa de UM teste: `trust-roots.spec.ts`
// aponta o gateway para o JWKS do Keycloak e manda um token assinado por esta
// chave. Ele é REJEITADO, com `unknown_key`. Sem esse teste, "o emissor da
// suíte é equivalente ao do compose" seria uma frase que ninguém pode conferir
// — e as duas raízes de confiança teriam virado uma só sem aviso.
//
// ESTE ARQUIVO NÃO PODE SER IMPORTADO POR CÓDIGO DE PRODUÇÃO. A regra
// `nothing-outside-tests-uses-the-test-issuer` do `dependency-cruiser` impede,
// com fixture negativa própria. O plano pede exatamente isso.
import { createPublicKey, createSign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Clock } from '@hospital/messaging'
import type { JsonWebKey, JsonWebKeySet } from '../src/jwks.ts'
import { PUBLISHED_TEST_KEYS, type TestKeyPair } from './keys.ts'

/** O `iss` do emissor local. Diferente do do Keycloak de propósito — ver o cabeçalho. */
export const LOCAL_ISSUER = 'https://local-issuer.hospital.invalid/realms/hospital'

/** O `aud` que o gateway exige. O mesmo nos dois emissores: é o nome do cliente. */
export const GATEWAY_AUDIENCE = 'hospital-gateway'

/** O caminho do JWKS. O mesmo sufixo que o Keycloak usa, para a URL ser reconhecível. */
export const JWKS_PATH = '/protocol/openid-connect/certs'

export function jwkOf(pair: TestKeyPair): JsonWebKey {
  const exported = createPublicKey(pair.publicKeyPem).export({ format: 'jwk' }) as Record<
    string,
    unknown
  >
  return {
    kty: String(exported['kty']),
    n: String(exported['n']),
    e: String(exported['e']),
    kid: pair.kid,
    alg: 'RS256',
    use: 'sig',
  }
}

export function keySetOf(pairs: readonly TestKeyPair[] = PUBLISHED_TEST_KEYS): JsonWebKeySet {
  return { keys: pairs.map((pair) => jwkOf(pair)) }
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

export interface TokenRequest {
  readonly subject: string
  readonly roles: readonly string[]
  readonly patientId?: string
  readonly practitionerId?: string
  readonly patientsUnderCare?: readonly string[]
  /** Por quantos segundos o token vale, contados do relógio injetado. */
  readonly livesForSeconds?: number
  /** Deslocamento de `nbf` em segundos. Positivo = ainda não vale. */
  readonly notBeforeOffsetSeconds?: number
  readonly issuer?: string
  readonly audience?: string
}

/**
 * Assina um token.
 *
 * `signWith` e `declareKid` são SEPARADOS, e essa separação é a única razão
 * pela qual o caso negativo "assinatura inválida" pode ser construído de
 * verdade: assina-se com a chave X e declara-se o `kid` de A. O gateway busca
 * a chave de A, confere contra a assinatura de X e recusa. Um teste que
 * simplesmente trocasse um caractere do token estaria testando o decodificador.
 */
export interface SigningOptions {
  readonly signWith: TestKeyPair
  readonly declareKid?: string
  /** O que vai no cabeçalho `alg`. Trocar isto é o caso negativo do algoritmo. */
  readonly declareAlgorithm?: string
  readonly clock: Clock
}

export function mintToken(request: TokenRequest, options: SigningOptions): string {
  const issuedAt = Math.floor(options.clock.now().getTime() / 1000)
  const header = {
    alg: options.declareAlgorithm ?? 'RS256',
    typ: 'JWT',
    kid: options.declareKid ?? options.signWith.kid,
  }
  const payload: Record<string, unknown> = {
    iss: request.issuer ?? LOCAL_ISSUER,
    aud: request.audience ?? GATEWAY_AUDIENCE,
    sub: request.subject,
    iat: issuedAt,
    exp: issuedAt + (request.livesForSeconds ?? 300),
    // A FORMA É A DO KEYCLOAK. Ver `src/claims.ts`: se o emissor local
    // inventasse um formato mais conveniente, a suíte estaria testando um
    // gateway que não é o que roda no compose.
    realm_access: { roles: [...request.roles] },
  }
  if (request.notBeforeOffsetSeconds !== undefined) {
    payload['nbf'] = issuedAt + request.notBeforeOffsetSeconds
  }
  if (request.patientId !== undefined) payload['patient_id'] = request.patientId
  if (request.practitionerId !== undefined) payload['practitioner_id'] = request.practitionerId
  if (request.patientsUnderCare !== undefined) {
    payload['patients_under_care'] = [...request.patientsUnderCare]
  }

  const signingInput = `${encode(header)}.${encode(payload)}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput, 'ascii')
  const signature = signer.sign(options.signWith.privateKeyPem).toString('base64url')
  return `${signingInput}.${signature}`
}

/**
 * Um token com `alg: none` e NENHUMA assinatura.
 *
 * Não dá para produzi-lo por `mintToken`: ele não tem terceiro segmento. É o
 * ataque clássico, e ele é construído literalmente — se o verificador
 * obedecesse ao cabeçalho, este token entraria como qualquer um.
 */
export function mintUnsignedToken(request: TokenRequest, clock: Clock): string {
  const issuedAt = Math.floor(clock.now().getTime() / 1000)
  const header = { alg: 'none', typ: 'JWT', kid: PUBLISHED_TEST_KEYS[0]?.kid ?? 'local-issuer-a' }
  const payload = {
    iss: request.issuer ?? LOCAL_ISSUER,
    aud: request.audience ?? GATEWAY_AUDIENCE,
    sub: request.subject,
    iat: issuedAt,
    exp: issuedAt + (request.livesForSeconds ?? 300),
    realm_access: { roles: [...request.roles] },
  }
  return `${encode(header)}.${encode(payload)}.`
}

export interface LocalIssuer {
  readonly url: string
  readonly jwksUrl: string
  readonly server: Server
  /** Quantas vezes o JWKS foi servido. É o que torna o cache do gateway asserível. */
  readonly requests: () => number
  stop(): Promise<void>
}

/** Sobe um servidor HTTP que publica o JWKS. Porta efêmera: nada a reservar. */
export async function startLocalIssuer(
  pairs: readonly TestKeyPair[] = PUBLISHED_TEST_KEYS,
): Promise<LocalIssuer> {
  let served = 0
  const document = Buffer.from(JSON.stringify(keySetOf(pairs)), 'utf8')
  const server = createServer((request, response) => {
    if (request.url !== JWKS_PATH) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{"error":"not the key set"}')
      return
    }
    served += 1
    response.writeHead(200, {
      'content-type': 'application/json',
      'content-length': String(document.byteLength),
    })
    response.end(document)
  })
  const address = await new Promise<AddressInfo>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const bound = server.address()
      if (bound === null || typeof bound === 'string') {
        reject(new Error('the local issuer did not bind to a TCP address'))
        return
      }
      resolve(bound)
    })
  })
  const url = `http://127.0.0.1:${address.port}`
  return {
    url,
    jwksUrl: `${url}${JWKS_PATH}`,
    server,
    requests: () => served,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      }),
  }
}
