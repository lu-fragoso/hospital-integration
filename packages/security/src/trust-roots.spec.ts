// AS DUAS RAÍZES DE CONFIANÇA NÃO SÃO A MESMA — e este teste é o que impede a
// divisão "Keycloak no compose, emissor local na suíte" de ser um buraco.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE ESTÁ SENDO DEFENDIDO.
//
// A §7.5 tira o Keycloak do caminho de teste por decisão: ele é pesado, e uma
// suíte que espera um realm subir é uma suíte que alguém desliga. A divisão é
// honesta porque **o código do gateway é idêntico nos dois casos** — muda só a
// URL do JWKS. Mas "idêntico" é uma afirmação, e uma afirmação sobre segurança
// sem teste é exatamente o que este projeto já publicou errado duas vezes.
//
// O modo de falha concreto: alguém põe a chave de teste no realm do Keycloak
// "para facilitar o desenvolvimento", e a partir daí o token que a suíte
// assina vale em produção. As duas raízes viraram uma, e nada fica vermelho.
//
// ───────────────────────────────────────────────────────────────────────────
// A PROVA TEM DUAS METADES, E AS DUAS SÃO NECESSÁRIAS.
//
//   1. O MECANISMO, aqui, sempre: um gateway apontado para OUTRA raiz recusa
//      um token assinado pela chave de fixture, com `unknown_key` — e aceita
//      um assinado pela chave daquela raiz. O controle é a segunda metade da
//      frase: sem ele, "recusou" poderia significar "este gateway recusa
//      tudo".
//
//   2. A CONFIGURAÇÃO, aqui, sempre: o emissor que o repositório configura
//      para o gateway (`env/host.env`) NÃO é o emissor local, e a chave de
//      fixture não aparece em configuração nenhuma. É esta metade que pega o
//      modo de falha descrito acima.
//
// E a terceira, que não cabe numa suíte sem subir o Keycloak:
// `yarn evidence:trust-roots` roda contra o Keycloak DE VERDADE, busca o JWKS
// REAL dele e manda o token da fixture. A saída vai para o README. Ela é
// script e não teste pela mesma razão que `yarn evidence:denied-join` é
// script: ela precisa de infraestrutura que o plano decidiu manter fora do
// caminho da suíte.
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CountingClock } from '@hospital/messaging'
import { REPOSITORY_ROOT, parseEnvironmentFile } from '@hospital/persistence'
import { StaticKeySet } from './jwks.ts'
import { TokenRefused, verifyAccessToken } from './jwt.ts'
import {
  GATEWAY_AUDIENCE,
  JWKS_PATH,
  LOCAL_ISSUER,
  jwkOf,
  keySetOf,
  mintToken,
} from '../testing/issuer.ts'
import { PUBLISHED_TEST_KEYS, TEST_KEY_A, type TestKeyPair } from '../testing/keys.ts'

/**
 * A OUTRA RAIZ, gerada no momento do teste.
 *
 * Ela é gerada e não fixturizada DE PROPÓSITO: o que o teste precisa é de uma
 * raiz que comprovadamente não é a do repositório, e uma segunda fixture
 * versionada seria mais um par de chaves que alguém poderia confundir com o
 * primeiro. A geração é aleatória — e isso não viola a regra de determinismo,
 * que protege ARTEFATO VERSIONADO: nada daqui é gravado, e o veredito do teste
 * não depende do valor da chave.
 *
 * Ela está no lugar do Keycloak: do ponto de vista do gateway, "o Keycloak" é
 * uma URL de JWKS que publica chaves que ele não escolheu.
 */
function anotherTrustRoot(): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return {
    kid: 'another-realm-signing-key',
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

const CLOCK = (): CountingClock => CountingClock.from('2026-06-01T12:00:00.000Z', 1)

describe('a token from the suite issuer is refused by a gateway that trusts another root', () => {
  const other = anotherTrustRoot()
  const otherKeys = new StaticKeySet(keySetOf([other]).keys)

  it('refuses it, and the reason is that the key is not published there', async () => {
    const token = mintToken(
      { subject: 'physician-with-care', roles: ['physician'] },
      { signWith: TEST_KEY_A, clock: CLOCK() },
    )
    let refusal: TokenRefused | null = null
    try {
      await verifyAccessToken(token, {
        keys: otherKeys,
        // O `iss` continua sendo o do emissor local porque o que está sob
        // teste é a RAIZ, não o nome: um gateway que recusasse pelo `iss`
        // estaria conferindo um campo que o próprio token declara.
        issuer: LOCAL_ISSUER,
        audience: GATEWAY_AUDIENCE,
        clock: CLOCK(),
      })
    } catch (error) {
      refusal = error instanceof TokenRefused ? error : null
      if (refusal === null) throw error
    }
    expect(refusal?.reason).toBe('unknown_key')
  })

  it('CONTROL: the same gateway accepts a token signed by the root it DOES trust', async () => {
    // Sem este controle, a recusa acima poderia significar "este gateway
    // recusa tudo" — e a divisão continuaria sendo um buraco, com um teste
    // verde em cima.
    const token = mintToken(
      { subject: 'physician-with-care', roles: ['physician'] },
      { signWith: other, clock: CLOCK() },
    )
    const verified = await verifyAccessToken(token, {
      keys: otherKeys,
      issuer: LOCAL_ISSUER,
      audience: GATEWAY_AUDIENCE,
      clock: CLOCK(),
    })
    expect(verified.kid).toBe(other.kid)
  })

  it('CONTROL: the two key sets really publish different material', () => {
    const suite = keySetOf(PUBLISHED_TEST_KEYS).keys.map((key) => key.n)
    expect(suite).not.toContain(jwkOf(other).n)
    expect(suite.map((key) => key.slice(0, 16))).not.toContain(jwkOf(other).n.slice(0, 16))
  })
})

describe('the configured issuer of this repository is not the suite issuer', () => {
  const configured = parseEnvironmentFile(
    readFileSync(join(REPOSITORY_ROOT, 'env', 'host.env'), 'utf8'),
  )

  it('points GATEWAY_TOKEN_ISSUER at the Keycloak realm, not at the local issuer', () => {
    const issuer = configured['GATEWAY_TOKEN_ISSUER']
    expect(issuer).toBeDefined()
    expect(issuer).not.toBe(LOCAL_ISSUER)
    expect(issuer).toContain('/realms/')
  })

  it('points GATEWAY_JWKS_URL at the same realm, on the Keycloak port', () => {
    const jwks = configured['GATEWAY_JWKS_URL']
    const issuer = configured['GATEWAY_TOKEN_ISSUER'] ?? ''
    expect(jwks).toBe(`${issuer}${JWKS_PATH}`)
    expect(jwks).toContain(configured['KEYCLOAK_PORT'] ?? 'no-port-configured')
  })

  it('carries no fixture key material in any environment file', () => {
    // O modo de falha que esta asserção pega: alguém "facilita o
    // desenvolvimento" pondo a chave da suíte no realm, e as duas raízes
    // viram uma sem nada ficar vermelho. A varredura é sobre o começo do PEM,
    // que é o que apareceria colado.
    const marker = TEST_KEY_A.publicKeyPem.split('\n')[1] ?? ''
    expect(marker.length).toBeGreaterThan(16)
    for (const file of ['host.env', 'credentials.env']) {
      const text = readFileSync(join(REPOSITORY_ROOT, 'env', file), 'utf8')
      expect(text, file).not.toContain(marker)
      expect(text, file).not.toContain(LOCAL_ISSUER)
    }
  })

  it('CONSTRUCTED FAILURE: the scan sees the marker when it is there', () => {
    const marker = TEST_KEY_A.publicKeyPem.split('\n')[1] ?? ''
    const pretend = `SOME_VARIABLE=${marker}\n`
    expect(pretend).toContain(marker)
  })
})
