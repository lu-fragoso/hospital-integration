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
