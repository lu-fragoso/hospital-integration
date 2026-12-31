// TLS — onde o material vive e como um processo o encontra.
//
// ───────────────────────────────────────────────────────────────────────────
// NADA AQUI É VERSIONADO, E A REGRA É DO PLANO: "certificados TLS são gerados
// na subida do container". A razão é concreta e não é higiene: um certificado
// tem data de validade DENTRO dele. Versionado, ele quebra o repositório
// sozinho num mês qualquer, e a correção seria gerar outro e commitá-lo — de
// novo. O diretório de material fica no `.gitignore` e o guarda
// `security-fixtures.spec.ts` assere que ele continua lá.
//
// UMA CA SÓ, E ISSO É DEMONSTRAÇÃO DECLARADA. O plano pede "TLS terminado no
// gateway com certificado gerado na subida" e "gateway→serviços também sobre
// TLS, com CA interna gerada na subida". Aqui as duas pontas são assinadas
// pela MESMA CA gerada na subida. Em produção seriam duas raízes diferentes —
// a da borda viria de uma CA pública, a interna de um PKI próprio —, e
// misturá-las significa que um certificado de serviço seria aceito na borda.
// Está dito no passo 9 e no README; o gatilho para separar é a primeira ponta
// exposta fora da rede do compose.
//
// O QUE NÃO ESTÁ CONSTRUÍDO: mTLS. O servidor apresenta certificado, o cliente
// não. O gateway é autenticado pelos serviços pela REDE (eles não publicam
// porta) e não por certificado de cliente. Isso está declarado no passo 9 e na
// tabela de decisões adiadas do README, que já listava "mTLS com certificado
// por serviço" antes desta fase existir.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Environment } from './environment.ts'

/** A variável que liga TLS. Ausente significa texto claro, e é o padrão da suíte. */
export const TLS_DIRECTORY_VARIABLE = 'HOSPITAL_TLS_DIR'

/** Os processos que recebem um certificado. Lista literal, pelo motivo de sempre. */
export const TLS_SUBJECTS = [
  'gateway',
  'ehr',
  'pharmacy',
  'laboratory',
  'orchestrator',
  // O MODELO DE LEITURA, da Fase 4. Ele atende TLS como os outros quatro: o
  // esquema do gateway segue a CA interna numa linha só, e um serviço em texto
  // claro atrás de quatro em TLS é a configuração que alguém acha que está
  // protegida e não está.
  'readmodel',
] as const
export type TlsSubject = (typeof TLS_SUBJECTS)[number]

export const CA_CERTIFICATE_FILE = 'internal-ca.crt'
export const CA_KEY_FILE = 'internal-ca.key'

export function certificateFileOf(subject: TlsSubject): string {
  return `${subject}.crt`
}

export function keyFileOf(subject: TlsSubject): string {
  return `${subject}.key`
}

/** O que um servidor precisa para atender em TLS, mais a CA que valida o outro lado. */
export interface TlsMaterial {
  readonly key: string
  readonly cert: string
  readonly ca: string
}

export class TlsMaterialMissing extends Error {
  constructor(path: string) {
    super(
      `${path} does not exist. ${TLS_DIRECTORY_VARIABLE} is set, so this process was told to ` +
        'serve TLS — and it refuses to fall back to cleartext. A fallback here is how a ' +
        'deployment ends up in the clear with nobody noticing.',
    )
    this.name = 'TlsMaterialMissing'
  }
}

function read(directory: string, file: string): string {
  const path = join(directory, file)
  if (!existsSync(path)) throw new TlsMaterialMissing(path)
  return readFileSync(path, 'utf8')
}

/**
 * O material de um processo, ou `null` quando TLS está desligado.
 *
 * NÃO HÁ FALLBACK SILENCIOSO: com a variável ausente devolve `null` (texto
 * claro, declarado); com a variável presente e o arquivo faltando, LANÇA. O
 * caminho do meio — "tenta TLS, e se não achar o arquivo serve em claro" — é
 * como um ambiente roda sem criptografia durante meses.
 */
export function readTlsMaterial(
  environment: Environment,
  subject: TlsSubject,
): TlsMaterial | null {
  const directory = environment[TLS_DIRECTORY_VARIABLE]
  if (directory === undefined || directory.trim().length === 0) return null
  return {
    key: read(directory, keyFileOf(subject)),
    cert: read(directory, certificateFileOf(subject)),
    ca: read(directory, CA_CERTIFICATE_FILE),
  }
}

/** Só a CA: é o que um CLIENTE precisa para validar o certificado do outro lado. */
export function readCertificateAuthority(environment: Environment): string | null {
  const directory = environment[TLS_DIRECTORY_VARIABLE]
  if (directory === undefined || directory.trim().length === 0) return null
  return read(directory, CA_CERTIFICATE_FILE)
}

/** `https` quando há material, `http` quando não. Um lugar só decide o esquema. */
export function schemeFor(material: TlsMaterial | string | null): 'http' | 'https' {
  return material === null ? 'http' : 'https'
}
