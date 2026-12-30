// O JWKS: cache com prazo, rotação por `kid`, e o emissor fora do ar.
//
// O prazo é medido pelo RELÓGIO INJETADO, e é por isso que este arquivo não
// tem um `sleep`: o que faz o cache vencer é o contador avançar, não o tempo
// passar. Uma suíte que esperasse cinco minutos para testar um cache de cinco
// minutos seria desligada na mesma semana.
//
// `fetchKeySet` É INJETADO e conta as buscas. Isso não é dublar o verificador:
// o que ele substitui é a REDE, e o que está sob teste é quando o código
// decide buscar — que é precisamente o que uma rede de verdade esconderia.
import { describe, expect, it } from 'vitest'
import { CountingClock } from '@hospital/messaging'
import { JwksUnavailable, RemoteKeySet, parseKeySet, publicKeyFrom, UnknownSigningKey } from './jwks.ts'
import { keySetOf } from '../testing/issuer.ts'
import { TEST_KEY_A, TEST_KEY_B } from '../testing/keys.ts'

function countingSource(
  documents: readonly unknown[],
  clock: CountingClock,
  options: { readonly cacheMilliseconds?: number; readonly refreshCooldownMilliseconds?: number } = {},
): { readonly keys: RemoteKeySet; readonly calls: () => number } {
  let call = 0
  const keys = new RemoteKeySet('https://issuer.invalid/certs', {
    clock,
    ...options,
    fetchKeySet: async () => {
      const document = documents[Math.min(call, documents.length - 1)]
      call += 1
      return document
    },
  })
  return { keys, calls: () => call }
}

describe('the key set is fetched once and then cached', () => {
  it('does not fetch again inside the cache window', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1_000)
    const source = countingSource([keySetOf([TEST_KEY_A])], clock, {
      cacheMilliseconds: 300_000,
    })
    await source.keys.keyFor(TEST_KEY_A.kid)
    await source.keys.keyFor(TEST_KEY_A.kid)
    await source.keys.keyFor(TEST_KEY_A.kid)
    expect(source.calls()).toBe(1)
  })

  it('fetches again once the window has passed on the INJECTED clock', async () => {
    // Passo de 60 s: cinco leituras passam de 300 s sem um `sleep` em lugar
    // nenhum. É a mesma manobra de "O problema do tempo" do plano do
    // WebSocket — a unidade é discreta, não milissegundo de parede.
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 60_000)
    const source = countingSource([keySetOf([TEST_KEY_A])], clock, {
      cacheMilliseconds: 300_000,
      refreshCooldownMilliseconds: 0,
    })
    for (let reading = 0; reading < 8; reading += 1) {
      await source.keys.keyFor(TEST_KEY_A.kid)
    }
    expect(source.calls()).toBeGreaterThan(1)
  })
})

describe('an unknown kid triggers at most one refresh, and then refuses', () => {
  it('refetches once, in case the key is new, and then gives up', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const source = countingSource([keySetOf([TEST_KEY_A])], clock, {
      cacheMilliseconds: 300_000,
      refreshCooldownMilliseconds: 30_000,
    })
    await expect(source.keys.keyFor('a-kid-that-does-not-exist')).rejects.toBeInstanceOf(
      UnknownSigningKey,
    )
    // Uma busca inicial mais UMA de reconferência.
    expect(source.calls()).toBe(2)
  })

  it('does not refetch again inside the cooldown, so an invented kid is not an amplifier', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const source = countingSource([keySetOf([TEST_KEY_A])], clock, {
      cacheMilliseconds: 300_000,
      refreshCooldownMilliseconds: 30_000,
    })
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(source.keys.keyFor('a-kid-that-does-not-exist')).rejects.toBeInstanceOf(
        UnknownSigningKey,
      )
    }
    // Cinco tentativas com `kid` inventado, DUAS buscas. Sem a carência
    // seriam seis — um laço de requisições ao emissor disparado por quem
    // sequer está autenticado.
    expect(source.calls()).toBe(2)
  })

  it('sees a key that appeared in the second document, which is rotation working', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const source = countingSource([keySetOf([TEST_KEY_A]), keySetOf([TEST_KEY_A, TEST_KEY_B])], clock, {
      cacheMilliseconds: 300_000,
      refreshCooldownMilliseconds: 0,
    })
    await source.keys.keyFor(TEST_KEY_A.kid)
    const rotated = await source.keys.keyFor(TEST_KEY_B.kid)
    expect(rotated.asymmetricKeyType).toBe('rsa')
  })
})

describe('an unreachable issuer refuses the request, it does not let it through', () => {
  it('throws JwksUnavailable instead of returning no key', async () => {
    const keys = new RemoteKeySet('https://issuer.invalid/certs', {
      clock: CountingClock.from('2026-06-01T12:00:00.000Z', 1),
      fetchKeySet: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    await expect(keys.keyFor(TEST_KEY_A.kid)).rejects.toBeInstanceOf(JwksUnavailable)
  })
})

describe('the key set document is parsed strictly', () => {
  it('refuses a document with no keys array', () => {
    expect(() => parseKeySet({ nope: true })).toThrow(/no "keys" array/)
  })

  it('refuses a document whose entries are not usable keys', () => {
    expect(() => parseKeySet({ keys: [{ kty: 'RSA' }] })).toThrow(/no usable key/)
  })

  it('refuses a symmetric key, which is the algorithm-confusion family by another door', () => {
    // Uma chave `oct` num JWKS faria material de segredo compartilhado entrar
    // como se fosse chave pública. Ver o comentário em `publicKeyFrom`.
    expect(() => publicKeyFrom({ kty: 'oct', kid: 'x', n: 'a', e: 'AQAB' })).toThrow(/cannot verify RS256/)
  })
})
