// `yarn evidence:trust-roots` — a prova contra o KEYCLOAK DE VERDADE.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE ESTE SCRIPT EXISTE PARA FECHAR.
//
// A §7.5 tira o Keycloak do caminho de teste por decisão, e a suíte usa um
// emissor local com par de chaves fixo. A divisão é honesta porque o código do
// gateway é IDÊNTICO nos dois casos — muda só a URL do JWKS. O risco é que
// "idêntico" vire "a mesma coisa": alguém põe a chave de teste no realm "para
// facilitar", e a partir daí o token que a suíte assina vale no compose.
//
// `trust-roots.spec.ts` prova o MECANISMO e a CONFIGURAÇÃO, sempre, sem
// Keycloak. Este script prova a terceira coisa, que não cabe numa suíte sem
// subir um container: que o JWKS REAL do Keycloak NÃO publica a chave da
// fixture, e que um token assinado por ela é recusado pelo caminho de
// validação de produção.
//
// Ele é script e não teste pelo mesmo motivo que `yarn evidence:denied-join` é
// script: precisa de infraestrutura que o plano decidiu manter fora do caminho
// da suíte. A saída vai para o README.
//
// ───────────────────────────────────────────────────────────────────────────
// ELE IMPORTA A CHAVE DE FIXTURE, e isso é deliberado e está declarado.
//
// `@hospital/security/testing` é proibido para código de produção pela regra
// `nothing-outside-tests-uses-the-test-issuer` do `dependency-cruiser`, e
// `scripts/` está na lista de exceções junto com os `.spec.ts` — ele é
// bancada, não serviço, e nenhum container o copia (o `Dockerfile` não copia
// `scripts/`). Sem essa exceção, a evidência não teria como ser produzida.
import { CountingClock } from '@hospital/messaging'
import { localEnvironment } from '@hospital/persistence'
import {
  parseKeySet,
  RemoteKeySet,
  StaticKeySet,
  TokenRefused,
  verifyAccessToken,
} from '@hospital/security'
import { GATEWAY_AUDIENCE, keySetOf, mintToken } from '@hospital/security/testing'
import { TEST_KEY_A } from '@hospital/security/testing'
import { httpCall } from '@hospital/messaging'
import { keycloakEndpoint, tokenFromKeycloak } from './keycloak.ts'

function write(line = ''): void {
  process.stdout.write(`${line}\n`)
}

async function main(): Promise<void> {
  const environment = localEnvironment()
  const endpoint = keycloakEndpoint(environment)
  const clock = CountingClock.from('2026-04-01T09:00:00.000Z', 1)

  write('THE TWO TRUST ROOTS, SIDE BY SIDE.')
  write('')
  write(`  the suite issuer : a fixed RSA key pair under packages/security/testing/`)
  write(`  the compose one  : ${endpoint.jwksUrl}`)
  write('')

  // 1. O JWKS REAL do Keycloak.
  const response = await httpCall(endpoint.jwksUrl, { headers: { accept: 'application/json' } })
  if (response.status !== 200) {
    throw new Error(
      `the Keycloak key set answered ${response.status}. Is the compose up? ` +
        '"docker compose up -d --wait" first.',
    )
  }
  const realmKeys = parseKeySet(JSON.parse(response.body.toString('utf8')) as unknown)
  const fixtureKeys = keySetOf().keys
  write(`1. THE REALM PUBLISHES ${realmKeys.keys.length} key(s), and none of them is the fixture.`)
  for (const key of realmKeys.keys) {
    write(`     kid=${key.kid} alg=${key.alg ?? 'RS256'} n=${key.n.slice(0, 24)}...`)
  }
  for (const key of fixtureKeys) {
    write(`     fixture kid=${key.kid} n=${key.n.slice(0, 24)}...`)
  }
  const shared = realmKeys.keys.filter((key) =>
    fixtureKeys.some((fixture) => fixture.n === key.n || fixture.kid === key.kid),
  )
  if (shared.length > 0) {
    throw new Error(
      `the realm publishes ${shared.length} key(s) that the suite also signs with. The two trust ` +
        'roots have become one, and a token minted by the test suite would be valid in the ' +
        'compose. This is the failure this evidence exists to catch.',
    )
  }
  write('     -> no overlap, by key material and by kid.')
  write('')

  // 2. O token da fixture, contra o JWKS do Keycloak.
  const fixtureToken = mintToken(
    { subject: 'suite-minted', roles: ['physician'], issuer: endpoint.issuer },
    { signWith: TEST_KEY_A, clock },
  )
  const realmKeySource = new RemoteKeySet(endpoint.jwksUrl, { clock })
  let refusal: TokenRefused | null = null
  try {
    await verifyAccessToken(fixtureToken, {
      keys: realmKeySource,
      issuer: endpoint.issuer,
      audience: GATEWAY_AUDIENCE,
      clock,
    })
  } catch (error) {
    if (!(error instanceof TokenRefused)) throw error
    refusal = error
  }
  if (refusal === null) {
    throw new Error(
      'the Keycloak key set ACCEPTED a token signed by the suite fixture. The division between ' +
        '"real issuer in the compose" and "local issuer in the suite" has become a hole.',
    )
  }
  write('2. A TOKEN SIGNED BY THE SUITE FIXTURE, verified against the REAL realm key set:')
  write(`     REFUSED  reason=${refusal.reason}`)
  write('')

  // 3. O CONTROLE. Sem ele, a recusa acima poderia significar "este
  //    verificador recusa tudo".
  const realToken = await tokenFromKeycloak('dr.alves', 'dr.alves', environment)
  const verified = await verifyAccessToken(realToken, {
    keys: realmKeySource,
    issuer: endpoint.issuer,
    audience: GATEWAY_AUDIENCE,
    clock,
  })
  write('3. CONTROL: a token issued BY the realm, verified against the SAME key set:')
  write(`     ACCEPTED kid=${verified.kid} sub=${String(verified.claims['sub']).slice(0, 8)}...`)
  write('')

  // 4. E o espelho: o token do Keycloak contra o JWKS da suíte.
  const suiteKeySource = new StaticKeySet(fixtureKeys)
  let mirrored: TokenRefused | null = null
  try {
    await verifyAccessToken(realToken, {
      keys: suiteKeySource,
      issuer: endpoint.issuer,
      audience: GATEWAY_AUDIENCE,
      clock,
    })
  } catch (error) {
    if (!(error instanceof TokenRefused)) throw error
    mirrored = error
  }
  if (mirrored === null) {
    throw new Error('the suite key set accepted a Keycloak token; the roots are the same')
  }
  write('4. AND THE MIRROR: a token issued by the realm, verified against the SUITE key set:')
  write(`     REFUSED  reason=${mirrored.reason}`)
  write('')
  write('The division is real in both directions: neither issuer can sign for the other.')
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
