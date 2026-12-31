// "O GATEWAY É A ÚNICA ENTRADA" — a afirmação da §7.5, como guarda sobre o
// arquivo que a torna verdadeira.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE ISTO É UM TESTE E NÃO SÓ UM PASSO DE CI.
//
// O CI roda o laço de `curl` contra as sete portas internas e falha se alguma
// responder. Esse passo é a prova **de que o sistema subido** se comporta
// assim — e ele custa um `docker compose up` para rodar.
//
// Este arquivo prova a outra metade, e é a metade que pega o erro ANTES: que o
// `docker-compose.yml` **continua** sem publicar aquelas portas. O modo de
// falha é banal e silencioso — alguém acrescenta `ports:` a um serviço para
// depurar e esquece de tirar —, e ele passaria em toda a suíte, em todo guarda
// e em todo benchmark. O único lugar onde ele apareceria é o `curl` do CI, que
// só roda depois de dez minutos de build.
//
// E a direção contrária também é asserida: o gateway **tem** de publicar as
// suas duas portas. Um guarda que só verificasse ausências ficaria verde num
// compose em que ninguém publica nada — e aí não há entrada nenhuma, que é
// outra coisa, não a mesma.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPOSITORY_ROOT = process.cwd()
const LINE_BREAK = /\r?\n/

/** Os serviços de negócio. Nenhum deles publica porta no perfil padrão. */
const SERVICES_WITHOUT_A_HOST_PORT = [
  'ehr',
  'pharmacy',
  'laboratory',
  'orchestrator',
  // O MODELO DE LEITURA, da Fase 4. Ele responde a pergunta que fecha a
  // narrativa da §7.3 e, mesmo assim, não publica porta: quem o expõe é o
  // gateway, numa rota com política própria. Um lado de leitura alcançável
  // direto seria a autorização por recurso contornável por quem souber a URL.
  'readmodel',
] as const

/** O que o perfil padrão publica, e só. */
const PUBLISHED: Readonly<Record<string, readonly string[]>> = {
  gateway: ['4000:4000', '4001:4001'],
  keycloak: ['4080:8080'],
  postgres: ['45432:5432'],
  rabbitmq: ['45672:5672'],
}

/** As portas internas que o `curl` do CI tenta e que não podem conectar. */
const CLOSED_PORTS = [
  '4010',
  '4020',
  '4021',
  '4030',
  '4032',
  '4033',
  '4040',
  // 4050, o modelo de leitura. Oito portas agora, e o laço do CI tenta as oito.
  '4050',
] as const

interface ComposeService {
  readonly name: string
  readonly lines: readonly string[]
}

/**
 * Lê o bloco de cada serviço do `docker-compose.yml`, por indentação.
 *
 * Um analisador de YAML de verdade seria mais robusto e traria uma dependência
 * para ler oito blocos de um arquivo que este repositório escreve. A
 * fragilidade possível — a indentação mudar — é coberta pelo piso: se a
 * varredura parar de encontrar serviços, o primeiro teste fica vermelho.
 */
function composeServices(file: string): readonly ComposeService[] {
  const lines = readFileSync(join(REPOSITORY_ROOT, file), 'utf8').split(LINE_BREAK)
  const start = lines.indexOf('services:')
  if (start === -1) throw new Error(`${file} has no "services:" block`)
  const services: ComposeService[] = []
  let current: { name: string; lines: string[] } | null = null
  for (const line of lines.slice(start + 1)) {
    if (/^[a-z]/.test(line)) break
    const header = /^ {2}([a-z][a-z0-9_-]*):\s*$/.exec(line)
    if (header?.[1] !== undefined) {
      if (current !== null) services.push(current)
      current = { name: header[1], lines: [] }
      continue
    }
    current?.lines.push(line)
  }
  if (current !== null) services.push(current)
  return services
}

/** As portas que um bloco de serviço publica, como `host:container`. */
function publishedPortsOf(service: ComposeService): readonly string[] {
  const ports: string[] = []
  let inside = false
  for (const line of service.lines) {
    if (/^ {4}ports:\s*$/.test(line)) {
      inside = true
      continue
    }
    if (inside) {
      const entry = /^ {6}- '([0-9]+:[0-9]+)'\s*$/.exec(line)
      if (entry?.[1] !== undefined) {
        ports.push(entry[1])
        continue
      }
      // Qualquer outra coisa no mesmo nível encerra a lista. Comentários
      // dentro dela são ignorados, e o `docker-compose.dev.yml` tem um.
      if (/^ {6}#/.test(line) || line.trim().length === 0) continue
      inside = false
    }
  }
  return ports
}

describe('the default profile publishes the gateway and nothing else', () => {
  const services = composeServices('docker-compose.yml')

  it('finds every service, so the scan is not reading an empty file', () => {
    // O piso. Sem ele, uma mudança de indentação deixaria as asserções abaixo
    // verdes sobre zero serviços — a pior forma de verde que existe.
    expect(services.map((service) => service.name).sort()).toEqual([
      'ehr',
      'gateway',
      'keycloak',
      'laboratory',
      'orchestrator',
      'pharmacy',
      'postgres',
      'rabbitmq',
      'readmodel',
      'tls',
    ])
  })

  for (const name of SERVICES_WITHOUT_A_HOST_PORT) {
    it(`${name} publishes no host port`, () => {
      const service = services.find((entry) => entry.name === name)
      expect(service, name).toBeDefined()
      expect(publishedPortsOf(service as ComposeService), name).toEqual([])
    })
  }

  it('the gateway publishes 4000 and 4001, which is the other half of the claim', () => {
    // Sem esta asserção, "ninguém publica porta" ficaria verde num compose sem
    // entrada nenhuma — que é outra coisa, não a mesma.
    const gateway = services.find((entry) => entry.name === 'gateway')
    expect(publishedPortsOf(gateway as ComposeService)).toEqual([...(PUBLISHED['gateway'] ?? [])])
  })

  it('publishes exactly the four sets the README names, and no fifth', () => {
    const published = Object.fromEntries(
      services
        .map((service) => [service.name, publishedPortsOf(service)] as const)
        .filter(([, ports]) => ports.length > 0),
    )
    expect(published).toEqual(PUBLISHED)
  })

  it('CONSTRUCTED FAILURE: a ports: block added to a service is seen', () => {
    const pretend: ComposeService = {
      name: 'ehr',
      lines: ['    ports:', "      - '4010:4010'", '    environment:'],
    }
    expect(publishedPortsOf(pretend)).toEqual(['4010:4010'])
  })
})

describe('the dev overlay is the only place the internal ports are opened', () => {
  const overlay = composeServices('docker-compose.dev.yml')

  it('opens exactly the ports the CI loop tries and expects to fail', () => {
    const opened = overlay
      .flatMap((service) => publishedPortsOf(service))
      .map((port) => port.split(':')[0] ?? '')
      .sort()
    expect(opened).toEqual([...CLOSED_PORTS].sort())
  })

  it('does not touch the gateway, because the gateway is not a development detail', () => {
    expect(overlay.map((service) => service.name)).not.toContain('gateway')
  })
})
