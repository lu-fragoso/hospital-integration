// Como a suíte e o `yarn db:migrate` rodado na máquina descobrem onde o banco
// está e com que senha entrar.
//
// A REGRA DE PRECEDÊNCIA É UMA SÓ: o que já está no ambiente VENCE. Os arquivos
// `env/*.env` são o piso, não o teto — é assim que o CI aponta a suíte para
// outro host sem editar arquivo versionado, e é assim que um desenvolvedor sobe
// um segundo Postgres sem mexer no repositório.
//
// NÃO HÁ DEFAULT DENTRO DO CÓDIGO. Nenhuma senha, nenhum host, nenhuma porta
// escrita num `??` em algum lugar. Um default em código é um valor que ninguém
// revisa e que continua funcionando depois que o arquivo de ambiente mudou —
// exatamente o tipo de divergência silenciosa que este repositório trata como
// defeito.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Environment } from './connection.ts'

export const ENVIRONMENT_FILES = ['credentials.env', 'host.env'] as const

const LINE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/

export function parseEnvironmentFile(text: string): Record<string, string> {
  const parsed: Record<string, string> = {}
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const match = LINE.exec(line)
    if (match === null) {
      throw new Error(`"${line}" is not a NAME=value line`)
    }
    const name = match[1]
    const value = match[2]
    if (name === undefined || value === undefined) continue
    parsed[name] = value
  }
  return parsed
}

/**
 * A raiz do repositório, resolvida a partir DESTE arquivo. `process.cwd()` seria
 * a raiz quando o vitest roda e o diretório do pacote quando alguém roda de
 * dentro dele.
 */
export const REPOSITORY_ROOT = join(__dirname, '..', '..', '..')

export function localEnvironment(processEnvironment: Environment = process.env): Environment {
  const floor: Record<string, string> = {}
  for (const file of ENVIRONMENT_FILES) {
    Object.assign(floor, parseEnvironmentFile(readFileSync(join(REPOSITORY_ROOT, 'env', file), 'utf8')))
  }
  // O ambiente do processo por último: ele vence.
  const merged: Record<string, string | undefined> = { ...floor }
  for (const [name, value] of Object.entries(processEnvironment)) {
    if (value !== undefined && value.length > 0) merged[name] = value
  }
  return merged
}
