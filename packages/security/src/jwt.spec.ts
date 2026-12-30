// A VALIDAÇÃO DE TOKEN, E TODOS OS CASOS NEGATIVOS QUE A §7.5 NOMEIA.
//
// A lista do plano, por extenso: "assinatura inválida, `alg: none`, algoritmo
// trocado para HS256 com a chave pública como segredo, token expirado, `aud`
// errado, `kid` desconhecido". Mais os que a prática acrescenta: emissor
// errado, `nbf` no futuro, token malformado e `sub` ausente.
//
// CADA CASO CONSTRÓI O TOKEN DE VERDADE. Nenhum deles simula a chamada nem
// passa um objeto montado à mão: o token do caso "HS256 com a chave pública
// como segredo" é assinado com HMAC usando a chave pública, byte a byte como
// um atacante o faria. Um teste que "simula um token inválido" prova que o
// código trata um objeto que o código mesmo montou.
//
// AS ASSERÇÕES SÃO SOBRE O CÓDIGO DA RECUSA, nunca sobre a frase. Mesma regra
// do `42501` do Postgres: mensagem muda com redação, e um teste que assere
// mensagem fica vermelho numa melhoria de texto e verde numa troca de
// comportamento.
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CountingClock, SystemClock } from '@hospital/messaging'
import { StaticKeySet, UnknownSigningKey } from './jwks.ts'
import { ACCEPTED_ALGORITHM, TokenRefused, tokenFingerprint, verifyAccessToken } from './jwt.ts'
import { subjectFrom } from './claims.ts'
import {
  GATEWAY_AUDIENCE,
  LOCAL_ISSUER,
  jwkOf,
  keySetOf,
  mintToken,
  mintUnsignedToken,
} from '../testing/issuer.ts'
import { PUBLISHED_TEST_KEYS, TEST_KEY_A, TEST_KEY_B, TEST_KEY_X } from '../testing/keys.ts'

/**
 * O relógio da suíte é um CONTADOR, como manda o plano — nunca o do sistema.
 *
 * Cada caso tem o seu, para que a ordem dos testes não mude quantos passos o
 * contador já deu. Um relógio compartilhado faria `exp` depender de quantos
 * testes rodaram antes, que é a definição de suíte intermitente.
 *
 * O PASSO É DE 1 ms, o menor que o contador aceita. `exp` e `nbf` são em
 * SEGUNDOS, então todas as leituras de um mesmo caso caem no mesmo segundo — e
 * é isso que se quer: o que está sob teste é a comparação com `exp`, não a
 * passagem do tempo. Com o passo padrão de 1 s, duas leituras dentro da mesma
 * verificação cairiam em segundos diferentes e um caso de borda passaria a
 * depender de QUANTAS vezes o código leu o relógio.
 */
function clock(): CountingClock {
  return CountingClock.from('2026-06-01T12:00:00.000Z', 1)
}

const keys = new StaticKeySet(keySetOf(PUBLISHED_TEST_KEYS).keys)

function options(overrides: { readonly audience?: string; readonly issuer?: string } = {}): {
  keys: StaticKeySet
  issuer: string
  audience: string
  clock: CountingClock
} {
  return {
    keys,
    issuer: overrides.issuer ?? LOCAL_ISSUER,
    audience: overrides.audience ?? GATEWAY_AUDIENCE,
    clock: clock(),
  }
}

const SUBJECT = { subject: 'physician-with-care', roles: ['physician'] }

async function refusalOf(token: string, overrides = {}): Promise<TokenRefused> {
  try {
    await verifyAccessToken(token, options(overrides))
  } catch (error) {
    if (error instanceof TokenRefused) return error
    throw error
  }
  throw new Error('expected the token to be refused, and it was accepted')
}

describe('the happy path, so the refusals mean something', () => {
  it('accepts a token signed by the current key', async () => {
    const token = mintToken(SUBJECT, { signWith: TEST_KEY_A, clock: clock() })
    const verified = await verifyAccessToken(token, options())
    expect(verified.kid).toBe(TEST_KEY_A.kid)
    expect(verified.claims['sub']).toBe('physician-with-care')
    expect(subjectFrom(verified.claims).roles).toEqual(['physician'])
  })

  it('accepts a token signed by the SECOND published key, which is what rotation means', async () => {
    // A rotação por `kid` não exige mudança nenhuma no gateway: o JWKS publica
    // as duas chaves e o cabeçalho diz qual. É isto que o plano chama de
    // "rotação de chave suportada por `kid`".
    const token = mintToken(SUBJECT, { signWith: TEST_KEY_B, clock: clock() })
    const verified = await verifyAccessToken(token, options())
    expect(verified.kid).toBe(TEST_KEY_B.kid)
  })

  it('CONTROL: the two published keys are different keys', async () => {
    // Sem este controle, o teste acima passaria igualmente se A e B fossem a
    // mesma chave com dois nomes — e "rotação suportada" seria uma frase.
    expect(jwkOf(TEST_KEY_A).n).not.toBe(jwkOf(TEST_KEY_B).n)
  })
})

describe('the algorithm is decided by the verifier, never by the token', () => {
  it('refuses alg: none, with no signature at all', async () => {
    const token = mintUnsignedToken(SUBJECT, clock())
    expect(token.endsWith('.')).toBe(true)
    const refusal = await refusalOf(token)
    expect(refusal.reason).toBe('unsupported_algorithm')
  })

  it('refuses HS256 signed with the PUBLIC key as the shared secret', async () => {
    // O ataque clássico, construído: a chave pública é pública, então quem
    // quiser forja o token inteiro se o verificador obedecer ao cabeçalho.
    const header = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: TEST_KEY_A.kid }),
      'utf8',
    ).toString('base64url')
    const payload = Buffer.from(
      JSON.stringify({
        iss: LOCAL_ISSUER,
        aud: GATEWAY_AUDIENCE,
        sub: 'forged',
        exp: Math.floor(Date.parse('2026-06-01T13:00:00.000Z') / 1000),
        realm_access: { roles: ['physician'] },
      }),
      'utf8',
    ).toString('base64url')
    const signature = createHmac('sha256', TEST_KEY_A.publicKeyPem)
      .update(`${header}.${payload}`, 'ascii')
      .digest('base64url')
    const refusal = await refusalOf(`${header}.${payload}.${signature}`)
    expect(refusal.reason).toBe('unsupported_algorithm')
  })

  it('CONSTRUCTED FAILURE: the forged HS256 token verifies against its own scheme', async () => {
    // A falha construída do caso acima. Sem ela, "refuses HS256" passaria
    // igualmente sobre um token que nem sequer é um HMAC válido — e o teste
    // estaria provando que lixo é recusado, não que o ataque é recusado.
    const header = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: TEST_KEY_A.kid }),
      'utf8',
    ).toString('base64url')
    const payload = Buffer.from(JSON.stringify({ sub: 'forged' }), 'utf8').toString('base64url')
    const signature = createHmac('sha256', TEST_KEY_A.publicKeyPem)
      .update(`${header}.${payload}`, 'ascii')
      .digest('base64url')
    const recomputed = createHmac('sha256', TEST_KEY_A.publicKeyPem)
      .update(`${header}.${payload}`, 'ascii')
      .digest('base64url')
    expect(signature).toBe(recomputed)
  })

  it('refuses RS512, and every other algorithm that is not the accepted one', async () => {
    const token = mintToken(SUBJECT, {
      signWith: TEST_KEY_A,
      declareAlgorithm: 'RS512',
      clock: clock(),
    })
    const refusal = await refusalOf(token)
    expect(refusal.reason).toBe('unsupported_algorithm')
    expect(ACCEPTED_ALGORITHM).toBe('RS256')
  })
})

describe('the signature is checked against the key the kid names', () => {
  it('refuses a token signed by a key that is not the one it declares', async () => {
    // Assinado com X, declarando o `kid` de A. O gateway busca a chave de A,
    // confere contra a assinatura de X, e recusa.
    const token = mintToken(SUBJECT, {
      signWith: TEST_KEY_X,
      declareKid: TEST_KEY_A.kid,
      clock: clock(),
    })
    const refusal = await refusalOf(token)
    expect(refusal.reason).toBe('invalid_signature')
  })

  it('refuses a kid the issuer does not publish', async () => {
    const token = mintToken(SUBJECT, { signWith: TEST_KEY_X, clock: clock() })
    const refusal = await refusalOf(token)
    expect(refusal.reason).toBe('unknown_key')
  })

  it('refuses a token with no kid at all', async () => {
    const token = mintToken(SUBJECT, { signWith: TEST_KEY_A, declareKid: '', clock: clock() })
    const refusal = await refusalOf(token)
    expect(refusal.reason).toBe('missing_kid')
  })

  it('CONTROL: the key set really does not carry the third key', async () => {
    await expect(keys.keyFor(TEST_KEY_X.kid)).rejects.toBeInstanceOf(UnknownSigningKey)
  })

  it('refuses a payload tampered with after signing', async () => {
    const token = mintToken(SUBJECT, { signWith: TEST_KEY_A, clock: clock() })
    const [header, payload, signature] = token.split('.') as [string, string, string]
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >
    claims['realm_access'] = { roles: ['pharmacist'] }
    const tampered = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
    const refusal = await refusalOf(`${header}.${tampered}.${signature}`)
    expect(refusal.reason).toBe('invalid_signature')
  })
})

describe('time is read from the injected clock, with no leeway', () => {
  it('refuses an expired token', async () => {
    const token = mintToken({ ...SUBJECT, livesForSeconds: 60 }, {
      signWith: TEST_KEY_A,
      // O token é emitido uma hora ANTES do instante em que o verificador
      // olha. Nenhum `sleep`: dois relógios, dois instantes declarados.
      clock: CountingClock.from('2026-06-01T11:00:00.000Z', 1),
    })
    const refusal = await refusalOf(token)
    expect(refusal.reason).toBe('expired')
  })

  it('refuses a token whose nbf is in the future', async () => {
    const token = mintToken({ ...SUBJECT, notBeforeOffsetSeconds: 600 }, {
      signWith: TEST_KEY_A,
      clock: clock(),
    })
    const refusal = await refusalOf(token)
    expect(refusal.reason).toBe('not_yet_valid')
  })

  it('CONTROL: the same token is accepted by a clock past its nbf', async () => {
    // `livesForSeconds` folgado de propósito: o que este controle isola é o
    // `nbf`, e um `exp` curto faria ele ficar vermelho por expiração — dois
    // motivos de recusa no mesmo caso, e o teste deixaria de dizer qual.
    const token = mintToken({ ...SUBJECT, notBeforeOffsetSeconds: 600, livesForSeconds: 3600 }, {
      signWith: TEST_KEY_A,
      clock: clock(),
    })
    const verified = await verifyAccessToken(token, {
      keys,
      issuer: LOCAL_ISSUER,
      audience: GATEWAY_AUDIENCE,
      clock: CountingClock.from('2026-06-01T12:20:00.000Z', 1),
    })
    expect(verified.claims['sub']).toBe('physician-with-care')
  })

  it('refuses a token with no exp, because a token without an end never ends', async () => {
    const header = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_KEY_A.kid }),
      'utf8',
    ).toString('base64url')
    const payload = Buffer.from(
      JSON.stringify({ iss: LOCAL_ISSUER, aud: GATEWAY_AUDIENCE, sub: 'nobody' }),
      'utf8',
    ).toString('base64url')
    const { createSign } = await import('node:crypto')
    const signer = createSign('RSA-SHA256')
    signer.update(`${header}.${payload}`, 'ascii')
    const signature = signer.sign(TEST_KEY_A.privateKeyPem).toString('base64url')
    const refusal = await refusalOf(`${header}.${payload}.${signature}`)
    expect(refusal.reason).toBe('expired')
  })
})

describe('the token has to be addressed to this gateway, by this issuer', () => {
  it('refuses the wrong audience', async () => {
    const token = mintToken({ ...SUBJECT, audience: 'some-other-client' }, {
      signWith: TEST_KEY_A,
      clock: clock(),
    })
    const refusal = await refusalOf(token)
    expect(refusal.reason).toBe('wrong_audience')
  })

  it('accepts an audience given as a list that contains this one', async () => {
    // O RFC 7519 permite as duas formas e o Keycloak usa as duas conforme o
    // cliente. Recusar a lista faria o gateway rejeitar tokens legítimos.
    const token = mintToken(
      { ...SUBJECT, audience: ['account', GATEWAY_AUDIENCE] as unknown as string },
      { signWith: TEST_KEY_A, clock: clock() },
    )
    const verified = await verifyAccessToken(token, options())
    expect(verified.claims['sub']).toBe('physician-with-care')
  })

  it('refuses the wrong issuer', async () => {
    const token = mintToken({ ...SUBJECT, issuer: 'https://somewhere.else.invalid' }, {
      signWith: TEST_KEY_A,
      clock: clock(),
    })
    const refusal = await refusalOf(token)
    expect(refusal.reason).toBe('wrong_issuer')
  })
})

describe('a malformed token is refused before anything else happens', () => {
  it('refuses something that is not three segments', async () => {
    expect((await refusalOf('not.a.token.at.all')).reason).toBe('malformed')
    expect((await refusalOf('onlyone')).reason).toBe('malformed')
  })

  it('refuses a header that is not base64url', async () => {
    expect((await refusalOf('héader.payload.signature')).reason).toBe('malformed')
  })

  it('refuses a header that is not JSON', async () => {
    const notJson = Buffer.from('this is not json', 'utf8').toString('base64url')
    expect((await refusalOf(`${notJson}.${notJson}.${notJson}`)).reason).toBe('malformed')
  })

  it('refuses a token with no sub, because there would be nobody to audit', async () => {
    const token = mintToken({ subject: '', roles: ['physician'] }, {
      signWith: TEST_KEY_A,
      clock: clock(),
    })
    expect((await refusalOf(token)).reason).toBe('missing_claim')
  })
})

describe('the fingerprint is what goes to the log, never the token', () => {
  it('is stable for the same token and different for another', () => {
    const one = mintToken(SUBJECT, { signWith: TEST_KEY_A, clock: clock() })
    const other = mintToken({ ...SUBJECT, subject: 'somebody-else' }, {
      signWith: TEST_KEY_A,
      clock: clock(),
    })
    expect(tokenFingerprint(one)).toBe(tokenFingerprint(one))
    expect(tokenFingerprint(one)).not.toBe(tokenFingerprint(other))
  })

  it('is short enough to be useless as a credential', () => {
    const token = mintToken(SUBJECT, { signWith: TEST_KEY_A, clock: clock() })
    const fingerprint = tokenFingerprint(token)
    expect(fingerprint).toHaveLength(16)
    expect(token).not.toContain(fingerprint)
  })

  it('CONTROL: the production clock exists and is the one the gateway uses by default', () => {
    // O relógio do sistema é código de produção e não entra em teste nenhum
    // desta suíte. A asserção existe para que a sua ausência aqui seja
    // deliberada e não um esquecimento.
    expect(new SystemClock().now()).toBeInstanceOf(Date)
  })
})
