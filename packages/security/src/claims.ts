// O SUJEITO — quem está pedindo —, derivado das reivindicações de um token já
// verificado.
//
// A FORMA DAS REIVINDICAÇÕES É A DO KEYCLOAK, e isso é decisão. Os papéis
// chegam em `realm_access.roles`, que é onde o Keycloak os põe; o emissor
// local da suíte emite EXATAMENTE a mesma forma. É o que torna verdadeira a
// frase da §7.5 — "o código do gateway é idêntico nos dois casos, muda só a
// URL do JWKS". Se o emissor local inventasse um formato mais conveniente, a
// suíte estaria testando um gateway que não é o que roda no compose.
//
// ───────────────────────────────────────────────────────────────────────────
// DE ONDE VEM A RELAÇÃO, E O QUE ISSO CUSTA — declarado, porque é a parte que
// um leitor atento questiona.
//
// "O médico vê os pacientes sob sua responsabilidade" precisa de uma fonte
// para "sob sua responsabilidade". Aqui ela é uma REIVINDICAÇÃO DO TOKEN
// (`patients_under_care`), e não uma consulta. O motivo é a §7.4 cobrando o
// preço dela: o gateway conecta ao Postgres como `gateway_app`, que não
// enxerga o schema `ehr` — ele não TEM como perguntar ao banco de quem é o
// paciente, e um `GRANT` que lhe desse esse acesso desfaria a fronteira que
// este repositório inteiro existe para demonstrar.
//
// O custo é real e fica escrito: uma lista de pacientes dentro do token não
// escala, e revogar uma responsabilidade exige esperar o token expirar. O
// GATILHO para trocar isto por uma consulta é nominal: o modelo de leitura da
// Fase 4, que o gateway PODE ler (`readmodel` é um schema, e um `GRANT` para
// ele não atravessa fronteira de serviço nenhuma). Está no passo 9.
//
// A relação de INSTÂNCIA — de que paciente é este exame — é outra coisa e vem
// de outro lugar; ver `apps/gateway/src/ownership.ts`.
import { ROLES, isRole, type Role } from './resources.ts'

/** Quem está pedindo, depois de o token ter sido verificado. */
export interface Subject {
  /** `sub` do token. É o que vai para `audit.access_log.subject`. */
  readonly id: string
  readonly roles: readonly Role[]
  /** Preenchido para o papel `patient`: qual paciente ele é. */
  readonly patientId: string | null
  /** Preenchido para `physician` e `pharmacist`: o registro profissional. */
  readonly practitionerId: string | null
  /** Os pacientes sob responsabilidade. Ver o cabeçalho para a origem e o custo. */
  readonly patientsUnderCare: readonly string[]
}

export class ClaimsRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ClaimsRefused'
  }
}

function readString(claims: Readonly<Record<string, unknown>>, name: string): string | null {
  const value = claims[name]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length === 0) {
    throw new ClaimsRefused(`the claim "${name}" is present and is not a non-empty string`)
  }
  return value
}

function readStringArray(
  claims: Readonly<Record<string, unknown>>,
  name: string,
): readonly string[] {
  const value = claims[name]
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new ClaimsRefused(`the claim "${name}" is present and is not an array of strings`)
  }
  return value as readonly string[]
}

/**
 * Os papéis, de `realm_access.roles`.
 *
 * PAPEL DESCONHECIDO É IGNORADO, NÃO RECUSADO, e a escolha tem um motivo: um
 * realm do Keycloak traz papéis internos (`offline_access`, `uma_authorization`)
 * em todo token, e recusá-los faria o gateway rejeitar tokens perfeitamente
 * válidos. O que NÃO é tolerado é o conjunto resultante ser vazio — um token
 * sem nenhum papel conhecido não autoriza nada, e a política devolve negação
 * com o motivo nomeado em vez de um `403` sem explicação.
 */
export function rolesFrom(claims: Readonly<Record<string, unknown>>): readonly Role[] {
  const realmAccess = claims['realm_access']
  if (realmAccess === undefined || realmAccess === null) return []
  if (typeof realmAccess !== 'object' || Array.isArray(realmAccess)) {
    throw new ClaimsRefused('the claim "realm_access" is present and is not an object')
  }
  const roles = readStringArray(realmAccess as Record<string, unknown>, 'roles')
  // A ordem é a de `ROLES`, não a do token: duas requisições com os mesmos
  // papéis em ordens diferentes produziriam dois nomes de política diferentes
  // na trilha de auditoria, e a trilha deixaria de ser comparável.
  return ROLES.filter((role) => roles.includes(role))
}

export function subjectFrom(claims: Readonly<Record<string, unknown>>): Subject {
  const id = readString(claims, 'sub')
  if (id === null) {
    throw new ClaimsRefused('the token has no "sub", and there is nobody to audit')
  }
  const roles = rolesFrom(claims)
  for (const role of roles) {
    if (!isRole(role)) throw new ClaimsRefused(`"${role}" is not a role of this platform`)
  }
  return {
    id,
    roles,
    patientId: readString(claims, 'patient_id'),
    practitionerId: readString(claims, 'practitioner_id'),
    patientsUnderCare: readStringArray(claims, 'patients_under_care'),
  }
}
