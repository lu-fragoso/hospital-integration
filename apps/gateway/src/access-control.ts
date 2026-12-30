// O PONTO DE APLICAÇÃO — autenticar, localizar o recurso, decidir, AUDITAR, e
// só então deixar passar.
//
// Os quatro transportes do gateway chamam ESTE arquivo. Nenhum deles tem o seu
// próprio ramo de decisão, e nenhum deles escreve a sua própria linha de
// auditoria. É a tradução literal da decisão D5 do plano: "a mesma função de
// política decide para REST, gRPC, GraphQL e WebSocket; nenhum transporte
// escreve a sua própria regra".
//
// ───────────────────────────────────────────────────────────────────────────
// A ORDEM DOS PASSOS É A DECISÃO, e ela tem uma consequência que precisa estar
// escrita.
//
//   1. autenticar          → 401 se o token não valer
//   2. localizar o recurso → pode custar uma chamada (ver `ownership.ts`)
//   3. decidir             → função pura, sem relógio e sem banco
//   4. AUDITAR             → síncrono, fail-closed: falhou, a requisição cai
//   5. aplicar             → 403, ou repassar ao serviço
//
// A auditoria acontece ANTES de o serviço ser chamado. A consequência: uma
// linha de `allow` registra que o acesso foi AUTORIZADO, não que ele teve
// sucesso — se o serviço de baixo cair em seguida, a linha fica lá. A troca é
// deliberada e a alternativa é pior: auditar depois significaria que uma
// leitura chegou ao prontuário e só então se descobriu que a trilha estava
// fora do ar. "Fail-closed" quer dizer que o dado não é tocado sem registro.
//
// 401 NÃO É AUDITADO EM `access_log`, E A RAZÃO É QUE NÃO HÁ SUJEITO. A coluna
// `subject` existe para responder "quem acessou", e um token que não valida
// não diz quem é ninguém — gravar `sub` de um token não verificado seria
// gravar o que o atacante escreveu. A tentativa aparece no log do processo,
// não na trilha. 403 É AUDITADO, porque aí há sujeito: alguém se identificou e
// foi recusado, e "negado" também é evento de auditoria.
import type {
  AuditTrail,
  Decision,
  Resource,
  ResourceReference,
  Subject,
  Transport,
  VerifiedToken,
} from '@hospital/security'
import { decide, subjectFrom, tokenFingerprint, TokenRefused } from '@hospital/security'
import type { OwnershipResolver } from './ownership.ts'
import type { ResourceLocator, RoutePolicy } from './routes.ts'

export class Unauthenticated extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message)
    this.name = 'Unauthenticated'
  }
}

export class Forbidden extends Error {
  constructor(readonly decision: Decision) {
    super(decision.reason)
    this.name = 'Forbidden'
  }
}

/** O que o gateway sabe de quem está pedindo, depois de verificar o token. */
export interface Principal {
  readonly subject: Subject
  readonly kid: string
  /** O SHA-256 truncado do token. Nunca o token. Ver `tokenFingerprint`. */
  readonly fingerprint: string
}

/**
 * Extrai o `Bearer` do cabeçalho.
 *
 * O esquema é comparado SEM diferenciar maiúsculas porque o RFC 7235 o define
 * assim, e um cliente que mande `bearer` minúsculo está certo. O que não é
 * aceito é a ausência do esquema: um cabeçalho com só o token é um cliente
 * adivinhando o protocolo.
 */
export function bearerFrom(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): string | null {
  const raw = headers['authorization']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value === undefined) return null
  const match = /^Bearer (.+)$/i.exec(value.trim())
  return match?.[1] ?? null
}

export type TokenVerifier = (token: string) => Promise<VerifiedToken>

export interface AccessControlDependencies {
  readonly verify: TokenVerifier
  readonly audit: AuditTrail
  readonly ownership: OwnershipResolver
}

export interface ResourceContext {
  /** Parâmetros de caminho, para `patient_in_path` e `owner_lookup`. */
  readonly params?: Readonly<Record<string, string>>
  /** Corpo já lido, para `patient_in_body`. */
  readonly body?: unknown
  /** O paciente que o transporte já extraiu — GraphQL e WebSocket. */
  readonly patientId?: string | null
  /** O identificador da instância, quando o transporte o conhece. */
  readonly resourceId?: string
}

export class AccessControl {
  constructor(private readonly dependencies: AccessControlDependencies) {}

  /** Passo 1. Sem token, ou com token recusado, não há sujeito. */
  async authenticate(
    headers: Readonly<Record<string, string | string[] | undefined>>,
  ): Promise<Principal> {
    const token = bearerFrom(headers)
    if (token === null) {
      throw new Unauthenticated(
        'no_bearer',
        'this gateway requires a bearer token; there is no anonymous access to patient data',
      )
    }
    let verified: VerifiedToken
    try {
      verified = await this.dependencies.verify(token)
    } catch (error) {
      if (error instanceof TokenRefused) {
        throw new Unauthenticated(error.reason, error.message)
      }
      throw error
    }
    return {
      subject: subjectFrom(verified.claims),
      kid: verified.kid,
      fingerprint: tokenFingerprint(token),
    }
  }

  /** Passo 2. De onde sai a instância do recurso, por tipo de localizador. */
  async locate(
    resource: Resource,
    locator: ResourceLocator,
    context: ResourceContext,
  ): Promise<ResourceReference> {
    switch (locator.kind) {
      case 'patient_in_path': {
        const patientId = context.params?.[locator.parameter] ?? ''
        return { resource, id: patientId, patientId: patientId.length === 0 ? null : patientId }
      }
      case 'patient_in_body': {
        const body = context.body
        const value =
          body !== null && typeof body === 'object'
            ? (body as Record<string, unknown>)[locator.field]
            : undefined
        const patientId = typeof value === 'string' && value.length > 0 ? value : null
        return { resource, id: patientId ?? '(no patient in the body)', patientId }
      }
      case 'owner_lookup': {
        const id = context.params?.[locator.parameter] ?? ''
        return this.dependencies.ownership.resolve({
          resource,
          id,
          service: locator.service,
          path: locator.path,
        })
      }
      case 'graphql':
      case 'websocket_subscribe': {
        const patientId = context.patientId ?? null
        return { resource, id: context.resourceId ?? patientId ?? '(unidentified)', patientId }
      }
      case 'unowned':
        return { resource, id: context.resourceId ?? '(unowned)', patientId: null }
    }
  }

  /**
   * Passos 3, 4 e 5. Decide, grava a linha, e lança `Forbidden` se for negação.
   *
   * O retorno é a decisão INTEIRA e não um booleano: quem chama precisa do
   * nome da política para a resposta e para o log, e um booleano faria cada
   * transporte reconstruir esse nome do seu jeito.
   */
  async authorize(
    principal: Principal,
    policy: RoutePolicy,
    transport: Transport,
    context: ResourceContext,
  ): Promise<Decision> {
    if (policy.kind === 'public') {
      throw new Error(
        'a public surface has nothing to authorize. Calling authorize on it would write an ' +
          'audit row for an access that has no subject, and the caller must branch before here.',
      )
    }
    const reference = await this.locate(policy.resource, policy.locate, context)
    const decision = decide({
      subject: principal.subject,
      resource: reference,
      action: policy.action,
    })
    // FAIL-CLOSED. `record` lança `AuditWriteFailed`, e nada aqui o captura:
    // ele sobe até a borda, que responde 503 e NÃO chama o serviço de baixo.
    await this.dependencies.audit.record({
      subject: principal.subject.id,
      resource: reference.resource,
      resourceId: reference.id,
      action: policy.action,
      transport,
      policy: decision.policy,
      decision: decision.allowed ? 'allow' : 'deny',
    })
    if (!decision.allowed) throw new Forbidden(decision)
    return decision
  }
}
