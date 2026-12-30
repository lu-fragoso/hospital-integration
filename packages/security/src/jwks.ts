// O JWKS — de onde sai a chave pública com que a assinatura é conferida.
//
// É O ÚNICO PONTO EM QUE O EMISSOR LOCAL E O KEYCLOAK DIFEREM. O gateway
// recebe uma `KeySource`; se ela aponta para `http://keycloak:8080/realms/.../certs`
// ou para o emissor local da suíte, nada mais no caminho de validação muda. É
// essa igualdade que a §7.5 chama de "o código do gateway é idêntico nos dois
// casos", e é por isso que ela pode ser verificada em vez de afirmada: o teste
// `trust-roots.spec.ts` troca a URL e nada mais, e o token do emissor local
// passa a ser REJEITADO.
//
// ROTAÇÃO DE CHAVE É POR `kid`, e o mecanismo é concreto: o JWKS publica mais
// de uma chave, o cabeçalho do token diz qual, e trocar a chave corrente do
// emissor não exige nenhuma mudança aqui. O que NÃO está construído é rotação
// operacional — ninguém gira chave neste repositório —, e isso está declarado
// no README e no passo 9.
//
// O CACHE TEM PRAZO E O PRAZO É LIDO DO RELÓGIO INJETADO. Sem cache, cada
// requisição buscaria o JWKS e o emissor viraria dependência síncrona de todo
// `GET`. Sem prazo, uma chave nova nunca seria vista. E sem a carência do
// `kid` desconhecido, um token com `kid` inventado faria o gateway buscar o
// JWKS a cada tentativa — um amplificador de carga acionado por quem não está
// autenticado.
import { createPublicKey, type KeyObject } from 'node:crypto'
import type { Clock } from '@hospital/messaging'

export interface JsonWebKey {
  readonly kty: string
  readonly kid: string
  readonly n: string
  readonly e: string
  readonly alg?: string
  readonly use?: string
}

export interface JsonWebKeySet {
  readonly keys: readonly JsonWebKey[]
}

export class UnknownSigningKey extends Error {
  constructor(readonly kid: string) {
    super(
      `no key with kid "${kid}" is published by the issuer. A token signed by a key the ` +
        'issuer does not publish is a token from somewhere else.',
    )
    this.name = 'UnknownSigningKey'
  }
}

export class JwksUnavailable extends Error {
  constructor(url: string, cause: unknown) {
    super(
      `the key set at ${url} could not be read: ${cause instanceof Error ? cause.message : String(cause)}. ` +
        'The gateway refuses the request instead of letting it through: an unreachable issuer is ' +
        'not a reason to trust a signature.',
    )
    this.name = 'JwksUnavailable'
  }
}

/** De onde a chave de um `kid` vem. É o único ponto de variação entre emissores. */
export interface KeySource {
  keyFor(kid: string): Promise<KeyObject>
}

/**
 * Converte uma chave do JWKS em `KeyObject`.
 *
 * `kty` É CONFERIDO AQUI, e não é zelo: uma chave `oct` (simétrica) num JWKS
 * faria `createPublicKey` aceitar material de segredo compartilhado como se
 * fosse chave pública, e o verificador de RS256 passaria a conferir contra
 * algo que o emissor também usa para assinar HS256. É a mesma família de
 * confusão de algoritmo que o caso negativo "HS256 com a chave pública como
 * segredo" exercita, entrando por outra porta.
 */
export function publicKeyFrom(jwk: JsonWebKey): KeyObject {
  if (jwk.kty !== 'RSA') {
    throw new Error(`a key of type "${jwk.kty}" cannot verify RS256; this platform signs with RSA`)
  }
  return createPublicKey({ key: { ...jwk }, format: 'jwk' })
}

/** Como o JSON cru do emissor vira um conjunto de chaves, recusando o que não é. */
export function parseKeySet(raw: unknown): JsonWebKeySet {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('the key set is not a JSON object')
  }
  const keys = (raw as Record<string, unknown>)['keys']
  if (!Array.isArray(keys)) {
    throw new Error('the key set has no "keys" array')
  }
  const parsed: JsonWebKey[] = []
  for (const entry of keys) {
    if (entry === null || typeof entry !== 'object') continue
    const key = entry as Record<string, unknown>
    if (
      typeof key['kty'] !== 'string' ||
      typeof key['kid'] !== 'string' ||
      typeof key['n'] !== 'string' ||
      typeof key['e'] !== 'string'
    ) {
      continue
    }
    parsed.push(key as unknown as JsonWebKey)
  }
  if (parsed.length === 0) {
    throw new Error('the key set carries no usable key')
  }
  return { keys: parsed }
}

export interface RemoteKeySetOptions {
  readonly clock: Clock
  /** Por quanto tempo o conjunto buscado vale. */
  readonly cacheMilliseconds?: number
  /** Carência entre duas buscas disparadas por `kid` desconhecido. */
  readonly refreshCooldownMilliseconds?: number
  /** Como o documento é buscado. Trocável no teste, sem dublar o verificador. */
  readonly fetchKeySet?: (url: string) => Promise<unknown>
}

const DEFAULT_CACHE_MILLISECONDS = 300_000
const DEFAULT_COOLDOWN_MILLISECONDS = 30_000

async function fetchOverHttp(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { accept: 'application/json' } })
  if (!response.ok) {
    throw new Error(`the issuer answered ${response.status}`)
  }
  return (await response.json()) as unknown
}

/** O JWKS de um emissor, buscado e guardado com prazo medido pelo relógio injetado. */
export class RemoteKeySet implements KeySource {
  private cached: JsonWebKeySet | null = null
  private fetchedAt = 0
  private lastMissFetchAt = Number.NEGATIVE_INFINITY
  private readonly clock: Clock
  private readonly cacheMilliseconds: number
  private readonly cooldownMilliseconds: number
  private readonly fetchKeySet: (url: string) => Promise<unknown>

  constructor(
    readonly url: string,
    options: RemoteKeySetOptions,
  ) {
    this.clock = options.clock
    this.cacheMilliseconds = options.cacheMilliseconds ?? DEFAULT_CACHE_MILLISECONDS
    this.cooldownMilliseconds = options.refreshCooldownMilliseconds ?? DEFAULT_COOLDOWN_MILLISECONDS
    this.fetchKeySet = options.fetchKeySet ?? fetchOverHttp
  }

  /** Quantas vezes o documento foi buscado. É o que torna o cache asserível. */
  fetches = 0

  private async load(): Promise<JsonWebKeySet> {
    let raw: unknown
    try {
      raw = await this.fetchKeySet(this.url)
    } catch (error) {
      throw new JwksUnavailable(this.url, error)
    }
    this.fetches += 1
    const set = parseKeySet(raw)
    this.cached = set
    this.fetchedAt = this.clock.now().getTime()
    return set
  }

  async keyFor(kid: string): Promise<KeyObject> {
    const now = this.clock.now().getTime()
    let set = this.cached
    if (set === null || now - this.fetchedAt >= this.cacheMilliseconds) {
      set = await this.load()
    }
    let found = set.keys.find((key) => key.kid === kid)
    if (found === undefined && now - this.lastMissFetchAt >= this.cooldownMilliseconds) {
      // Uma chave nova pode ter aparecido desde a última busca. UMA tentativa,
      // e a carência impede que um `kid` inventado vire um laço de requisições
      // ao emissor disparado por quem ainda não está autenticado.
      this.lastMissFetchAt = now
      set = await this.load()
      found = set.keys.find((key) => key.kid === kid)
    }
    if (found === undefined) throw new UnknownSigningKey(kid)
    return publicKeyFrom(found)
  }
}

/** O conjunto em memória: o que a suíte usa quando o assunto não é a busca. */
export class StaticKeySet implements KeySource {
  constructor(private readonly keys: readonly JsonWebKey[]) {}

  async keyFor(kid: string): Promise<KeyObject> {
    const found = this.keys.find((key) => key.kid === kid)
    if (found === undefined) throw new UnknownSigningKey(kid)
    return publicKeyFrom(found)
  }
}
