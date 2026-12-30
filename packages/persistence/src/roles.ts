// Os roles do banco, nomeados uma vez.
//
// Em inglês, como todo nome de objeto SQL do projeto (§2.6). A lista é literal
// e não derivada do diretório de migrations: acrescentar um role é um ato
// deliberado que tem de aparecer num diff, e uma lista que se descobre sozinha
// aceitaria um role novo sem ninguém decidir nada.

/** Um role de aplicação: um por serviço, dono do seu schema, sem acesso ao dos outros. */
export const APPLICATION_ROLES = [
  'ehr_app',
  'pharmacy_app',
  'laboratory_app',
  'readmodel_app',
  // O MEDIADOR DA SAGA. Não é um dos serviços da §7.1 — é o dono do log de
  // orquestração, e ele tem role próprio pela mesma razão que `audit` tem:
  // se o log do mediador morasse no schema de um serviço, aquele serviço seria
  // o orquestrador por acidente de localização, e a comparação com a
  // coreografia ficaria viciada. Ver a migration 009.
  'saga_app',
  // O GATEWAY, acrescentado na Fase 3b. Ele é o único role de aplicação SEM
  // SCHEMA PRÓPRIO, e a ausência é a decisão: ele não tem dado, tem decisão.
  // O que ele pode no banco é `INSERT` e `SELECT` em `audit` — e `role-isolation.spec.ts`
  // assere que `SELECT` em `ehr`, `pharmacy` e `laboratory` é negado com
  // `42501`, porque um gateway que enxergasse o schema dos serviços seria o
  // quinto serviço a atravessar a fronteira que este repositório demonstra.
  // Ver a migration 014.
  'gateway_app',
] as const

export type ApplicationRole = (typeof APPLICATION_ROLES)[number]

/**
 * O dono do schema de auditoria. NÃO é um serviço e não tem aplicação por trás.
 * Existe para que nenhum role que ESCREVE na trilha seja DONO dela — sem isso,
 * `REVOKE UPDATE, DELETE` seria reversível por quem ele restringe.
 */
export const AUDIT_OWNER = 'audit_owner'

/**
 * O superusuário. Aplica exatamente uma migration (`000`), porque `CREATE ROLE`
 * não é delegável, e nunca mais aparece: nenhum teste e nenhum serviço conecta
 * por aqui fora do runner e do controle negativo que prova que a asserção de
 * role consegue distinguir os dois.
 */
export const ADMIN_ROLE = 'admin'

export type MigrationRole = ApplicationRole | typeof AUDIT_OWNER | typeof ADMIN_ROLE

export const MIGRATION_ROLES: readonly MigrationRole[] = [
  ADMIN_ROLE,
  ...APPLICATION_ROLES,
  AUDIT_OWNER,
]

export function isMigrationRole(value: string): value is MigrationRole {
  return (MIGRATION_ROLES as readonly string[]).includes(value)
}

/**
 * O nome da variável de ambiente que carrega a senha de um role.
 *
 * O `admin` é a exceção e o nome dela não foi escolhido aqui: `POSTGRES_USER`,
 * `POSTGRES_PASSWORD` e `POSTGRES_DB` são as variáveis que a IMAGEM OFICIAL do
 * Postgres consome para criar o superusuário e o banco. Usar os mesmos nomes
 * faz `env/credentials.env` servir ao container e à aplicação sem duplicação e
 * sem interpolação — e duplicação de credencial entre dois arquivos é como os
 * dois lados passam a discordar.
 */
export const ADMIN_PASSWORD_VARIABLE = 'POSTGRES_PASSWORD'
export const ADMIN_USER_VARIABLE = 'POSTGRES_USER'
export const DATABASE_VARIABLE = 'POSTGRES_DB'

export function passwordVariableFor(role: MigrationRole): string {
  return role === ADMIN_ROLE ? ADMIN_PASSWORD_VARIABLE : `POSTGRES_${role.toUpperCase()}_PASSWORD`
}
