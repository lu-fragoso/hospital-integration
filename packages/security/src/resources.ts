// OS NOMES DA AUTORIZAÇÃO — papéis, recursos, ações e relações, num lugar só.
//
// Eles são listas LITERAIS e não derivadas de nada. A razão é a mesma que vale
// para `PHARMACY_RPC_NAMES` e para `APPLICATION_ROLES`: uma lista que se
// descobre sozinha aceita um papel novo, ou um recurso novo, sem ninguém
// decidir nada — e aqui "ninguém decidiu nada" significa "a matriz ganhou uma
// linha que nenhum teste cobre".
//
// EM INGLÊS, como todo identificador deste repositório (§2.6): nome de papel,
// de recurso, de ação e de política atravessam o fio, entram em `audit.access_log`
// e aparecem em mensagem de erro. Comentário e documentação, em português.

/**
 * Os três papéis da §7.5, com os nomes que o enunciado dá a eles.
 *
 * `physician` é o médico, `pharmacist` o farmacêutico, `patient` o paciente.
 * Não há `admin`: um papel que pode tudo é a forma mais rápida de uma matriz
 * de autorização deixar de significar alguma coisa, e não há nada neste
 * repositório que precise dele.
 */
export const ROLES = ['physician', 'pharmacist', 'patient'] as const
export type Role = (typeof ROLES)[number]

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value)
}

/**
 * Os recursos protegidos.
 *
 * `exam` é o único exposto por MAIS DE UM TRANSPORTE com a mesma leitura por
 * trás — REST, GraphQL e WebSocket —, e é por isso que a matriz de
 * conformidade pode compará-los em vez de testar três coisas diferentes.
 * `pharmacy_command` é o quarto transporte (gRPC) e está sobre outro recurso:
 * os comandos de estoque e dispensação da Farmácia.
 *
 * `patient_history` É O QUINTO, E CHEGOU COM A FASE 4. Ele não é "prescrição
 * mais exame": é uma VISÃO, derivada por projeção, e tem política própria
 * porque a pergunta que ele responde é outra. A alternativa — reaproveitar
 * `patient_record` — faria o farmacêutico, que não lê prontuário, herdar a
 * negação certa pelo motivo errado, e faria qualquer mudança futura na
 * política de prontuário mexer no modelo de leitura sem que ninguém notasse.
 *
 * ELE NÃO TEM NENHUMA REGRA DE ESCRITA, e a ausência é a decisão: um modelo de
 * leitura só se escreve por evento. Uma rota de escrita aqui seria o lado de
 * leitura aceitando comando, que é o oposto de CQRS.
 */
export const RESOURCES = [
  'patient_record',
  'prescription',
  'exam',
  'pharmacy_command',
  'patient_history',
] as const
export type Resource = (typeof RESOURCES)[number]

/** Ler e escrever. Dois verbos, porque um terceiro sem caso de uso é matriz inflada. */
export const ACTIONS = ['read', 'write'] as const
export type Action = (typeof ACTIONS)[number]

/**
 * A RELAÇÃO entre o sujeito e a INSTÂNCIA do recurso — a terceira dimensão da
 * matriz, e a que separa "RBAC na rota" de "RBAC no recurso".
 *
 *   `self`       — o recurso é do próprio sujeito (o paciente lendo o seu registro)
 *   `under_care` — o paciente do recurso está sob responsabilidade do sujeito
 *   `none`       — nenhuma das duas. É o caso que todo mundo esquece de testar,
 *                  e é onde mora a negação mais importante: o médico lendo um
 *                  paciente que não é dele.
 *
 * `unscoped` não existe de propósito. Um recurso sem instância — os comandos
 * da Farmácia — tem relação `none`, e a política é quem decide que, para
 * aquele recurso, a relação não entra na conta. Inventar um quarto valor que
 * significa "ignore esta coluna" faria a matriz ter uma casa que nenhuma
 * negação pode ocupar.
 */
export const RELATIONS = ['self', 'under_care', 'none'] as const
export type Relation = (typeof RELATIONS)[number]

/**
 * A referência a uma INSTÂNCIA de recurso, como a política a recebe.
 *
 * `patientId` é o que amarra a instância a uma pessoa, e é ele que decide a
 * relação. Para `pharmacy_command` ele é `null`: um comando de estoque não é
 * de ninguém, e fingir que é faria a relação mentir.
 */
export interface ResourceReference {
  readonly resource: Resource
  /** O identificador da instância, como ele aparece na trilha de auditoria. */
  readonly id: string
  readonly patientId: string | null
}

/** Como o recurso é escrito em `audit.access_log.resource`. */
export function resourceLabel(reference: ResourceReference): string {
  return reference.resource
}
