// A GERAÇÃO DO MATERIAL TLS — na subida, nunca no repositório.
//
// Uma CA interna e um certificado por processo, todos criados quando o
// ambiente sobe. No compose isto é um serviço de inicialização que escreve num
// volume compartilhado e TERMINA; os outros containers o esperam com
// `condition: service_completed_successfully`. Na suíte é a mesma função,
// chamada com um diretório ignorado pelo git.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE `openssl` E NÃO NODE.
//
// O Node sabe VERIFICAR e PARSEAR certificado (`crypto.X509Certificate`), e
// não sabe EMITIR: não há API pública para assinar um X.509. As alternativas
// eram uma biblioteca de terceiros (`node-forge`, `selfsigned`) ou o `openssl`
// que toda distribuição tem. A segunda foi escolhida porque a dependência é um
// binário do sistema e não um pacote no `yarn.lock` — e porque é literalmente
// a ferramenta que alguém usaria para fazer isto à mão.
//
// O CUSTO ESTÁ DECLARADO E É REAL: a imagem `node:alpine` NÃO traz o `openssl`,
// e o `Dockerfile` o instala com `apk add --no-cache openssl`. Uma camada a
// mais na imagem, escrita no `Dockerfile` ao lado do motivo.
//
// ───────────────────────────────────────────────────────────────────────────
// A GERAÇÃO NÃO É DETERMINÍSTICA, E NÃO PRECISA SER.
//
// Toda chave nova é aleatória. A regra do projeto — "nada de aleatoriedade em
// coisa versionada" — continua valendo inteira, porque **nada disto é
// versionado**: o diretório está no `.gitignore` e nenhum `results.json` lê
// daqui. É a mesma separação que o plano aplica a latência e à trilha de
// auditoria: a regra protege o artefato, não proíbe o mundo.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CA_CERTIFICATE_FILE,
  CA_KEY_FILE,
  TLS_SUBJECTS,
  certificateFileOf,
  keyFileOf,
  type TlsSubject,
} from './tls.ts'

export class OpenSslMissing extends Error {
  constructor(cause: unknown) {
    super(
      'the "openssl" command is not available, and this platform generates its TLS material on ' +
        'startup instead of versioning it. Install openssl (the Docker image does it with ' +
        '"apk add --no-cache openssl"). Cause: ' +
        (cause instanceof Error ? cause.message : String(cause)),
    )
    this.name = 'OpenSslMissing'
  }
}

function openssl(args: readonly string[]): void {
  try {
    execFileSync('openssl', [...args], { stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new OpenSslMissing(error)
    const stderr = (error as { stderr?: Buffer }).stderr
    throw new Error(
      `openssl ${args.join(' ')} failed: ${stderr === undefined ? String(error) : stderr.toString('utf8')}`,
    )
  }
}

/**
 * Os nomes pelos quais cada processo é alcançado.
 *
 * O MESMO CERTIFICADO SERVE DENTRO E FORA DO COMPOSE, e é por isso que cada um
 * tem o nome do serviço E `localhost` E `127.0.0.1` nas SANs. Sem o nome do
 * serviço, o gateway falharia ao chamar `https://laboratory:4030`; sem
 * `localhost`, a suíte falharia ao chamar `https://127.0.0.1:...`. Um
 * certificado que só serve num dos dois lados é como se descobre, no
 * `docker compose up`, que a suíte estava testando outra coisa.
 */
export function subjectAlternativeNamesOf(subject: TlsSubject): readonly string[] {
  return [`DNS:${subject}`, 'DNS:localhost', 'IP:127.0.0.1']
}

const CERTIFICATE_DAYS = 365

/** Todos os arquivos que um diretório completo tem. */
export function expectedFiles(): readonly string[] {
  return [
    CA_CERTIFICATE_FILE,
    CA_KEY_FILE,
    ...TLS_SUBJECTS.flatMap((subject) => [certificateFileOf(subject), keyFileOf(subject)]),
  ]
}

export function materialIsComplete(directory: string): boolean {
  return expectedFiles().every((file) => existsSync(join(directory, file)))
}

export interface GenerationReport {
  readonly directory: string
  readonly authority: string
  readonly subjects: readonly TlsSubject[]
  readonly regenerated: boolean
}

/**
 * Gera a CA e um certificado por processo.
 *
 * `force` existe para o teste que precisa de um material NOVO — por exemplo,
 * uma segunda CA, para provar que um certificado assinado por outra raiz é
 * recusado.
 */
export function generateTlsMaterial(directory: string, force = false): GenerationReport {
  if (!force && materialIsComplete(directory)) {
    return {
      directory,
      authority: join(directory, CA_CERTIFICATE_FILE),
      subjects: TLS_SUBJECTS,
      regenerated: false,
    }
  }
  mkdirSync(directory, { recursive: true })
  const caKey = join(directory, CA_KEY_FILE)
  const caCertificate = join(directory, CA_CERTIFICATE_FILE)

  openssl([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    caKey,
    '-out',
    caCertificate,
    '-days',
    String(CERTIFICATE_DAYS),
    '-subj',
    '/CN=hospital-integration internal CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ])

  for (const subject of TLS_SUBJECTS) {
    const key = join(directory, keyFileOf(subject))
    const certificate = join(directory, certificateFileOf(subject))
    const request = join(directory, `${subject}.csr`)
    const extensions = join(directory, `${subject}.ext`)
    writeFileSync(
      extensions,
      `subjectAltName=${subjectAlternativeNamesOf(subject).join(',')}\n` +
        'basicConstraints=critical,CA:FALSE\n' +
        'keyUsage=critical,digitalSignature,keyEncipherment\n' +
        'extendedKeyUsage=serverAuth\n',
      'utf8',
    )
    openssl([
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      request,
      '-subj',
      `/CN=${subject}`,
    ])
    openssl([
      'x509',
      '-req',
      '-in',
      request,
      '-CA',
      caCertificate,
      '-CAkey',
      caKey,
      '-CAcreateserial',
      '-out',
      certificate,
      '-days',
      String(CERTIFICATE_DAYS),
      '-extfile',
      extensions,
    ])
    // O CSR e o arquivo de extensões são andaimes. Deixá-los no diretório
    // faria `materialIsComplete` continuar verdadeiro sobre um diretório
    // sujo, e um `.srl` com número de série antigo confundiria a releitura.
    rmSync(request, { force: true })
    rmSync(extensions, { force: true })
  }

  return {
    directory,
    authority: caCertificate,
    subjects: TLS_SUBJECTS,
    regenerated: true,
  }
}
