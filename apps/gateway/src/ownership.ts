// DE QUEM É ESTE RECURSO — a pergunta que o gateway não consegue responder
// sozinho, e o preço que a §7.4 cobra da camada de autorização.
//
// ───────────────────────────────────────────────────────────────────────────
// O PROBLEMA, POR EXTENSO.
//
// `GET /exams/EXM-00002` é uma leitura de recurso identificado. Para decidir
// por RECURSO — e não só por rota — o gateway precisa saber de qual paciente é
// aquele exame. Ele NÃO PODE perguntar ao banco: ele conecta como
// `gateway_app`, que tem `USAGE` em `audit` e em mais nada. Um `GRANT` que lhe
// desse `SELECT` em `laboratory.exams` desfaria exatamente a fronteira que o
// `yarn evidence:denied-join` existe para demonstrar — o gateway passaria a
// ser o quinto serviço que enxerga o schema dos outros quatro.
//
// Então ele PERGUNTA, ao serviço dono, por uma rota interna. Uma chamada a
// mais por requisição de recurso identificado. O custo está declarado no passo
// 9 e no ADR-003, e o GATILHO para tirá-lo é nominal: o modelo de leitura da
// Fase 4 vive no schema `readmodel`, que não é de serviço nenhum — um `GRANT`
// de leitura ali para `gateway_app` não atravessa fronteira de serviço, e a
// posse passa a ser uma consulta local.
//
// ───────────────────────────────────────────────────────────────────────────
// RECURSO INEXISTENTE RESPONDE 403, NÃO 404 — e isso é deliberado.
//
// Se um exame que não existe respondesse 404 e um exame de outro paciente
// respondesse 403, a diferença entre as duas respostas seria um ORÁCULO DE
// EXISTÊNCIA: qualquer um com um token válido poderia varrer identificadores e
// descobrir quais existem. Com posse desconhecida a relação é `none`, e `none`
// não é concedida a ninguém para exame nem para prescrição — as duas
// situações respondem a mesma coisa.
//
// O custo é de usabilidade e está declarado: um cliente legítimo que erre o
// identificador recebe "proibido" em vez de "não existe".
import { jsonCall } from '@hospital/messaging'
import type { Resource, ResourceReference } from '@hospital/security'
import { CircuitOpen, type BreakerRegistry } from './circuit-breaker.ts'
import type { UpstreamConfiguration, UpstreamName } from './upstreams.ts'

export interface OwnershipQuestion {
  readonly resource: Resource
  readonly id: string
  readonly service: UpstreamName
  /** O caminho interno, com `:id`. */
  readonly path: string
}

export interface OwnershipResolver {
  resolve(question: OwnershipQuestion): Promise<ResourceReference>
}

/** O que a rota interna de posse responde. */
export interface OwnershipAnswer {
  readonly patientId: string
}

export function parseOwnershipAnswer(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null
  const patientId = (body as Record<string, unknown>)['patientId']
  return typeof patientId === 'string' && patientId.length > 0 ? patientId : null
}

export class UpstreamOwnershipResolver implements OwnershipResolver {
  constructor(
    private readonly upstreams: UpstreamConfiguration,
    private readonly breakers: BreakerRegistry,
  ) {}

  async resolve(question: OwnershipQuestion): Promise<ResourceReference> {
    const endpoint = this.upstreams.endpoints[question.service]
    const url = `${endpoint.rest}${question.path.replace(':id', encodeURIComponent(question.id))}`
    const breaker = this.breakers.of(question.service)
    let patientId: string | null = null
    try {
      const outcome = await breaker.run(
        () =>
          jsonCall(url, {
            ...(this.upstreams.certificateAuthority === null
              ? {}
              : { ca: this.upstreams.certificateAuthority }),
          }),
        (result) => result.status >= 500,
      )
      // 404 É RESPOSTA, NÃO FALHA: o serviço está de pé e disse que não
      // conhece o identificador. Contá-lo como falha faria o circuit breaker
      // abrir porque alguém digitou um id errado.
      patientId = outcome.status === 200 ? parseOwnershipAnswer(outcome.body) : null
    } catch (error) {
      if (error instanceof CircuitOpen) throw error
      // O serviço dono não respondeu. Sem posse não há relação, e sem relação
      // a decisão é negar — nunca "deixa passar porque não deu para conferir".
      patientId = null
    }
    return { resource: question.resource, id: question.id, patientId }
  }
}
