// COMO UM SCRIPT PEGA UM TOKEN DE VERDADE NO KEYCLOAK.
//
// Fluxo de credenciais de senha (`password grant`), contra o realm `hospital`
// importado do `env/keycloak/hospital-realm.json`. É o fluxo que um cliente de
// linha de comando usa; o navegador usaria o código de autorização, e a Fase 5
// é quem traz o navegador.
//
// ESTE ARQUIVO NÃO ENTRA NO CAMINHO DE TESTE, e isso é decisão da §7.5: o
// Keycloak é demonstração declarada, a suíte usa um emissor local com par de
// chaves fixo, e o que liga os dois é que o gateway não sabe a diferença. Quem
// prova que as duas raízes NÃO são a mesma é `trust-roots.spec.ts` (sempre) e
// `yarn evidence:trust-roots` (contra este container).
import { httpCall } from '@hospital/messaging'
import type { Environment } from '@hospital/persistence'

export interface KeycloakEndpoint {
  readonly issuer: string
  readonly tokenUrl: string
  readonly jwksUrl: string
  readonly clientId: string
}

function required(environment: Environment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${variable} must be set; see env/host.env`)
  }
  return value
}

export function keycloakEndpoint(environment: Environment): KeycloakEndpoint {
  const issuer = required(environment, 'GATEWAY_TOKEN_ISSUER')
  return {
    issuer,
    tokenUrl: `${issuer}/protocol/openid-connect/token`,
    jwksUrl: required(environment, 'GATEWAY_JWKS_URL'),
    clientId: required(environment, 'KEYCLOAK_CLIENT_ID'),
  }
}

export class KeycloakRefused extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(
      `Keycloak answered ${status} to the password grant: ${body}. Is the compose up, and did ` +
        'the realm import finish? "docker compose logs keycloak" says.',
    )
    this.name = 'KeycloakRefused'
  }
}

/** Um token de acesso para um usuário do realm. Senha igual ao nome, por fixture. */
export async function tokenFromKeycloak(
  username: string,
  password: string,
  environment: Environment,
): Promise<string> {
  const endpoint = keycloakEndpoint(environment)
  const form = new URLSearchParams({
    grant_type: 'password',
    client_id: endpoint.clientId,
    username,
    password,
    scope: 'openid',
  })
  const response = await httpCall(endpoint.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  })
  const text = response.body.toString('utf8')
  if (response.status !== 200) throw new KeycloakRefused(response.status, text)
  const body = JSON.parse(text) as { access_token?: unknown }
  if (typeof body.access_token !== 'string') {
    throw new KeycloakRefused(response.status, 'the answer carried no access_token')
  }
  return body.access_token
}

/** As reivindicações de um token, SEM verificar — é só para imprimir na demonstração. */
export function claimsOf(token: string): Record<string, unknown> {
  const payload = token.split('.')[1] ?? ''
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>
}
