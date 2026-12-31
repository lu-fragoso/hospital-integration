// A POLÍTICA — e ela é UMA função, consumida por quatro transportes.
//
// A decisão D5 do plano põe isto num pacote e não num middleware do gateway, e
// a razão é a quarta falha que este projeto já cometeu: superfície divergindo
// entre transportes. No repositório irmão ela foi barata — `limit: -5` devolvia
// 195 itens no gRPC e 400 no REST. Aqui ela seria de segurança: o mesmo
// recurso exposto por REST e por GraphQL, com o RBAC cobrindo um e não o
// outro. **A forma de não cometê-la é não haver uma segunda regra para
// divergir**, e `decide` é essa única regra.
//
// O teste de conformidade (`e2e/cross-transport-conformance.spec.ts`) roda a
// MESMA matriz contra os quatro transportes e falha se as decisões divergirem.
// Ele não confere que o código é o mesmo — confere que o COMPORTAMENTO é.
//
// ───────────────────────────────────────────────────────────────────────────
// A MATRIZ É DADO, NÃO CÓDIGO, e isso tem uma consequência concreta: ela pode
// ser enumerada. `policy.spec.ts` percorre papel × recurso × ação × relação —
// as 72 casas — e compara com uma tabela literal. Uma regra nova sem a casa
// correspondente fica vermelha; uma casa que mudou de valor aparece no diff do
// teste. Uma matriz escrita como `if` aninhado não tem como ser percorrida, e
// é assim que uma linha de autorização passa a existir sem ninguém saber.
//
// NEGAR É O PADRÃO, E É O PADRÃO POR CONSTRUÇÃO. Não há `else { return allow }`
// em lugar nenhum: a decisão é "existe uma regra que permite?", e a ausência
// de regra é negação. Uma rota nova sem política é negada em produção E é
// build vermelho em `apps/gateway/src/policy-coverage.spec.ts` — as duas
// coisas, porque a primeira sozinha vira um 403 misterioso em produção e a
// segunda sozinha vira um default-allow no dia em que o teste for contornado.
import type { Subject } from './claims.ts'
import type { Action, Relation, Resource, ResourceReference, Role } from './resources.ts'

/** Os transportes que exercem a decisão. A matriz de conformidade roda contra os quatro. */
export const TRANSPORTS = ['rest', 'grpc', 'graphql', 'websocket'] as const
export type Transport = (typeof TRANSPORTS)[number]

export interface PolicyRule {
  /** O nome que vai para `audit.access_log.policy`. Estável, porque a trilha é lida. */
  readonly name: string
  readonly role: Role
  readonly resource: Resource
  readonly action: Action
  /** As relações em que a regra concede. Fora delas, não há regra — e não haver regra é negar. */
  readonly relations: readonly Relation[]
  readonly rationale: string
}

/**
 * AS REGRAS, por extenso.
 *
 * Leia-as como a §7.5 as enuncia: "médico vê os pacientes sob sua
 * responsabilidade; farmacêutico vê prescrições a dispensar e nenhum
 * prontuário; paciente vê o SEU registro e nada mais".
 *
 * As negações NÃO aparecem aqui — elas são a ausência. O que aparece por
 * extenso são as três casas em que a relação é irrelevante **de propósito**, e
 * cada uma traz o motivo, porque uma casa que ignora a relação é exatamente
 * onde um RBAC "por recurso" volta a ser "por rota" sem ninguém notar.
 */
export const POLICY_RULES: readonly PolicyRule[] = [
  {
    name: 'physician.patient_record.read',
    role: 'physician',
    resource: 'patient_record',
    action: 'read',
    relations: ['under_care'],
    rationale: 'o médico lê o prontuário de quem está sob sua responsabilidade, e de mais ninguém',
  },
  {
    name: 'physician.prescription.read',
    role: 'physician',
    resource: 'prescription',
    action: 'read',
    relations: ['under_care'],
    rationale: 'as receitas que ele leria são as dos seus pacientes',
  },
  {
    name: 'physician.prescription.write',
    role: 'physician',
    resource: 'prescription',
    action: 'write',
    relations: ['under_care'],
    rationale: 'prescrever para quem não é seu paciente é o caso que esta matriz existe para negar',
  },
  {
    name: 'physician.exam.read',
    role: 'physician',
    resource: 'exam',
    action: 'read',
    relations: ['under_care'],
    rationale: 'o laudo é dado clínico do paciente, e o vínculo é o mesmo do prontuário',
  },
  {
    name: 'physician.exam.write',
    role: 'physician',
    resource: 'exam',
    action: 'write',
    relations: ['under_care'],
    rationale: 'pedir exame é ato do médico assistente',
  },
  {
    name: 'pharmacist.prescription.read',
    role: 'pharmacist',
    resource: 'prescription',
    action: 'read',
    // A RELAÇÃO É IRRELEVANTE AQUI, E É DELIBERADO. O farmacêutico dispensa a
    // receita que chega ao balcão; ele não tem vínculo com o paciente, e a
    // Farmácia nem sequer tem o conceito de paciente — é o achado que o
    // `benchmark/patient-history/` publica. Exigir relação nesta casa faria a
    // dispensação depender de um dado que o serviço não possui.
    relations: ['self', 'under_care', 'none'],
    rationale: 'quem dispensa precisa ler a receita, e não há vínculo clínico para exigir',
  },
  {
    name: 'pharmacist.pharmacy_command.read',
    role: 'pharmacist',
    resource: 'pharmacy_command',
    action: 'read',
    relations: ['self', 'under_care', 'none'],
    rationale: 'estoque e reserva não são de ninguém; a relação não tem o que ligar',
  },
  {
    name: 'pharmacist.pharmacy_command.write',
    role: 'pharmacist',
    resource: 'pharmacy_command',
    action: 'write',
    relations: ['self', 'under_care', 'none'],
    rationale: 'reservar, dispensar, liberar e cancelar são o trabalho do farmacêutico',
  },
  {
    name: 'patient.patient_record.read',
    role: 'patient',
    resource: 'patient_record',
    action: 'read',
    relations: ['self'],
    rationale: 'o seu registro, e nada mais',
  },
  {
    name: 'patient.prescription.read',
    role: 'patient',
    resource: 'prescription',
    action: 'read',
    relations: ['self'],
    rationale: 'as suas receitas',
  },
  {
    name: 'patient.exam.read',
    role: 'patient',
    resource: 'exam',
    action: 'read',
    relations: ['self'],
    rationale: 'os seus exames — inclusive o empurrado pelo WebSocket',
  },
  // ─────────────────────────────────────────────────────────────────────
  // O MODELO DE LEITURA, da Fase 4. DUAS regras, e nenhuma de escrita.
  //
  // Quem lê o histórico composto de um paciente é quem lê o prontuário dele:
  // o médico responsável e o próprio paciente. O FARMACÊUTICO NÃO ESTÁ AQUI,
  // e a ausência é a mesma decisão da §7.5 — "farmacêutico vê prescrições a
  // dispensar e nenhum prontuário". O histórico é dado clínico; a receita que
  // chega ao balcão é outra coisa, e ele continua lendo aquela.
  //
  // A relação é calculada do mesmo jeito e pelo mesmo dado: o paciente da
  // rota. O modelo de leitura NÃO é consultado para autorizar — a decisão
  // acontece antes dele, com o identificador que veio do caminho.
  {
    name: 'physician.patient_history.read',
    role: 'physician',
    resource: 'patient_history',
    action: 'read',
    relations: ['under_care'],
    rationale: 'o histórico composto é do paciente sob sua responsabilidade, e de mais ninguém',
  },
  {
    name: 'patient.patient_history.read',
    role: 'patient',
    resource: 'patient_history',
    action: 'read',
    relations: ['self'],
    rationale: 'o seu histórico, e nada mais',
  },
]

// ───────────────────────────────────────────────────────────────────────────
// A RELAÇÃO
//
// É ela que separa "RBAC na rota" de "RBAC no recurso". Sem esta função, a
// política decidiria por papel e método, e `GET /patients/PAT-0002` seria
// idêntico a `GET /patients/PAT-0001` para um médico — que é exatamente a
// negação que a §7.5 chama de "o que todo mundo esquece".
//
// `self` VENCE `under_care` quando as duas valem. O caso é estreito (alguém
// que fosse paciente e médico do mesmo registro) e a ordem está fixada para
// que o nome da política escrito na trilha de auditoria seja o mesmo em duas
// execuções iguais.

export function relationOf(subject: Subject, reference: ResourceReference): Relation {
  if (reference.patientId === null) return 'none'
  if (subject.patientId !== null && subject.patientId === reference.patientId) return 'self'
  if (subject.patientsUnderCare.includes(reference.patientId)) return 'under_care'
  return 'none'
}

export interface AuthorizationRequest {
  readonly subject: Subject
  readonly resource: ResourceReference
  readonly action: Action
}

export interface Decision {
  readonly allowed: boolean
  /** O nome da regra que concedeu, ou `deny:<recurso>.<ação>`. Vai para a trilha. */
  readonly policy: string
  readonly relation: Relation
  readonly reason: string
}

/** O nome que uma negação carrega. Determinístico, porque a trilha é comparada. */
export function denialPolicyName(resource: Resource, action: Action): string {
  return `deny:${resource}.${action}`
}

/**
 * A DECISÃO. Uma função, sem estado, sem relógio, sem banco.
 *
 * Que ela seja pura não é estética: é o que permite à matriz de conformidade
 * rodar a mesma pergunta contra quatro transportes e comparar as respostas sem
 * precisar de um deles de pé para saber qual é a resposta certa.
 */
export function decide(request: AuthorizationRequest): Decision {
  const relation = relationOf(request.subject, request.resource)
  if (request.subject.roles.length === 0) {
    return {
      allowed: false,
      policy: denialPolicyName(request.resource.resource, request.action),
      relation,
      reason: 'the token carries no role this platform knows',
    }
  }
  for (const rule of POLICY_RULES) {
    if (!request.subject.roles.includes(rule.role)) continue
    if (rule.resource !== request.resource.resource) continue
    if (rule.action !== request.action) continue
    if (!rule.relations.includes(relation)) continue
    return { allowed: true, policy: rule.name, relation, reason: rule.rationale }
  }
  return {
    allowed: false,
    policy: denialPolicyName(request.resource.resource, request.action),
    relation,
    reason:
      `no rule grants ${request.subject.roles.join('+')} the ${request.action} of ` +
      `${request.resource.resource} with relation "${relation}"`,
  }
}

/**
 * A decisão para um papel isolado — a forma que a matriz de teste percorre.
 *
 * Ela existe para que a enumeração das 72 casas não precise fabricar um
 * `Subject` com reivindicações plausíveis para cada combinação: o que a matriz
 * pergunta é "este papel, neste recurso, nesta ação, nesta relação", e é isso
 * o que esta função responde — pela MESMA `decide`, nunca por uma segunda
 * implementação.
 */
export function decideForRole(
  role: Role,
  resource: Resource,
  action: Action,
  relation: Relation,
): Decision {
  const patientId = 'PAT-MATRIX'
  const subject: Subject = {
    id: `matrix:${role}`,
    roles: [role],
    patientId: relation === 'self' ? patientId : null,
    practitionerId: null,
    patientsUnderCare: relation === 'under_care' ? [patientId] : [],
  }
  const reference: ResourceReference = {
    resource,
    id: `${resource}:matrix`,
    // `none` com instância existente é o caso interessante: o recurso TEM dono
    // e o dono não é este sujeito. `pharmacy_command` não tem dono, e aí o
    // `null` é o próprio fato.
    patientId: resource === 'pharmacy_command' ? null : patientId,
  }
  return decide({ subject, resource: reference, action })
}
