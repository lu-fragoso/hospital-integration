// COMO UM SCRIPT RODADO NA MÁQUINA ALCANÇA SERVIÇOS QUE ESTÃO EM TLS.
//
// O material TLS é gerado na SUBIDA e nunca versionado, e o compose o escreve
// num diretório montado do host (`./.tls`) em vez de num volume anônimo. A
// escolha é deliberada: com um volume, a CA ficaria do lado de dentro do
// Docker e `yarn demo:saga`, `curl` e a suíte precisariam copiá-la de lá antes
// de conseguirem falar com qualquer coisa. Montado, o host tem a CA pelo mesmo
// ato que os containers têm o certificado.
//
// `.tls/` ESTÁ NO `.gitignore`, e `security-fixtures.spec.ts` assere que
// continua — porque um certificado versionado carrega data de validade dentro
// e quebra o repositório sozinho em algum mês.
//
// AUSENTE SIGNIFICA TEXTO CLARO, e isso não é um fallback escondido: é o
// estado em que a suíte e o benchmark rodam, porque eles sobem os seus
// próprios processos sem `HOSPITAL_TLS_DIR`. O que seria um fallback escondido
// — e não existe — é um serviço configurado para TLS servindo em claro; esse
// caso LANÇA, em `readTlsMaterial`.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CA_CERTIFICATE_FILE, TLS_DIRECTORY_VARIABLE } from '@hospital/security'
import { REPOSITORY_ROOT } from '@hospital/persistence'

/** Onde o compose escreve o material, visto do host. */
export const HOST_TLS_DIRECTORY = join(REPOSITORY_ROOT, '.tls')

export interface InternalTls {
  readonly certificateAuthority: string | null
  readonly scheme: 'http' | 'https'
  readonly socketScheme: 'ws' | 'wss'
}

export function internalTls(environment: NodeJS.ProcessEnv = process.env): InternalTls {
  const directory = environment[TLS_DIRECTORY_VARIABLE] ?? HOST_TLS_DIRECTORY
  const path = join(directory, CA_CERTIFICATE_FILE)
  if (!existsSync(path)) {
    return { certificateAuthority: null, scheme: 'http', socketScheme: 'ws' }
  }
  return {
    certificateAuthority: readFileSync(path, 'utf8'),
    scheme: 'https',
    socketScheme: 'wss',
  }
}
