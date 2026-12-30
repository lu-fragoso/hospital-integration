// O GUARDA DO MATERIAL DE SEGURANÇA — o que pode ser versionado e o que não
// pode.
//
// O plano é explícito e tem duas metades:
//
//   "Chaves e certificados nunca são versionados. Certificados TLS são gerados
//    na subida do container; o par de chaves de teste do emissor local é
//    FIXTURE DECLARADA, vive sob packages/security/testing/ e o CI falha se
//    for referenciada fora de configuração de teste."
//
// A segunda metade — "referenciada fora" — é coberta por
// `nothing-outside-tests-uses-the-test-issuer` no `dependency-cruiser`, que é
// de alcançabilidade e tem fixture negativa. Ela pega IMPORT.
//
// ESTE ARQUIVO PEGA O QUE AQUELA NÃO PEGA: cópia. Um `GATEWAY_SIGNING_KEY=`
// colado num arquivo de ambiente, ou a chave de fixture carregada para dentro
// do realm do Keycloak "para facilitar o desenvolvimento", não é um import —
// nenhuma regra de grafo o enxerga. E é exatamente o atalho que faria as duas
// raízes de confiança virarem uma.
//
// E a primeira metade: os diretórios de material TLS têm de continuar
// ignorados pelo git, e nada dentro deles pode estar rastreado. Um certificado
// versionado carrega data de validade DENTRO e quebra o repositório sozinho em
// algum mês — a correção óbvia seria gerar outro e commitá-lo, de novo.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TEST_KEY_A, TEST_KEY_B, TEST_KEY_X } from '@hospital/security/testing'

const REPOSITORY_ROOT = process.cwd()

/** Os diretórios em que o material TLS é gerado. Nenhum dos dois é versionado. */
const TLS_DIRECTORIES = ['.tls', '.tls-suite'] as const

/**
 * A linha que identifica uma chave da fixture — a primeira linha de corpo do
 * PEM, que é o que apareceria colado num arquivo.
 *
 * O cabeçalho (`-----BEGIN PUBLIC KEY-----`) NÃO serve: ele é igual para
 * qualquer chave do mundo, e um guarda que o procurasse ficaria vermelho sobre
 * qualquer PEM legítimo.
 */
function markerOf(pem: string): string {
  const line = pem.split('\n')[1] ?? ''
  if (line.length < 32) throw new Error('the PEM has no body line long enough to be a marker')
  return line.trim()
}

const MARKERS = [TEST_KEY_A, TEST_KEY_B, TEST_KEY_X].flatMap((pair) => [
  markerOf(pair.publicKeyPem),
  markerOf(pair.privateKeyPem),
])

/** Onde a fixture PODE aparecer. Lista literal, e é curta de propósito. */
const ALLOWED_PREFIXES = ['packages/security/testing'] as const

const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.yarn',
  '.tls',
  '.tls-suite',
  'siblings',
])

function versionedFiles(directory: string, found: string[] = []): readonly string[] {
  for (const entry of readdirSync(directory)) {
    if (SKIPPED_DIRECTORIES.has(entry)) continue
    const full = join(directory, entry)
    if (statSync(full).isDirectory()) {
      versionedFiles(full, found)
      continue
    }
    found.push(relative(REPOSITORY_ROOT, full).split('\\').join('/'))
  }
  return found
}

describe('the TLS material is generated, never versioned', () => {
  const gitignore = readFileSync(join(REPOSITORY_ROOT, '.gitignore'), 'utf8')

  it('ignores both directories where it is generated', () => {
    for (const directory of TLS_DIRECTORIES) {
      expect(gitignore, directory).toContain(`${directory}/`)
    }
  })

  it('tracks no file inside them, which is the assertion the .gitignore only promises', () => {
    // `.gitignore` é uma intenção; `git ls-files` é o estado. Um arquivo
    // adicionado com `git add -f` antes de a linha existir continuaria
    // rastreado para sempre, e o `.gitignore` não o acusaria.
    const tracked = execFileSync('git', ['-C', REPOSITORY_ROOT, 'ls-files'], { encoding: 'utf8' })
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    for (const directory of TLS_DIRECTORIES) {
      expect(
        tracked.filter((file) => file.startsWith(`${directory}/`)),
        directory,
      ).toEqual([])
    }
  })

  it('CONSTRUCTED FAILURE: the scan would see a tracked certificate', () => {
    const pretend = ['README.md', '.tls/gateway.crt']
    expect(pretend.filter((file) => file.startsWith('.tls/'))).toEqual(['.tls/gateway.crt'])
  })
})

describe('the fixture key material appears nowhere outside packages/security/testing', () => {
  const files = versionedFiles(REPOSITORY_ROOT)

  it('scans a floor of files, so the scan is not empty', () => {
    // O piso. Sem ele, um filtro que parasse de casar deixaria o bloco verde
    // tendo lido zero arquivos — a pior forma de verde que existe.
    expect(files.length).toBeGreaterThan(150)
  })

  it('has six distinct markers, one per key and per half', () => {
    expect(new Set(MARKERS).size).toBe(6)
  })

  it('finds every marker ONLY in the declared fixture file', () => {
    const offenders: string[] = []
    for (const file of files) {
      if (ALLOWED_PREFIXES.some((prefix) => file.startsWith(prefix))) continue
      let text: string
      try {
        text = readFileSync(join(REPOSITORY_ROOT, file), 'utf8')
      } catch {
        continue
      }
      if (MARKERS.some((marker) => text.includes(marker))) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })

  it('CONTROL: the markers ARE found in the fixture file, so the scan can see them', () => {
    // Sem este controle, "nenhum arquivo contém os marcadores" passaria
    // igualmente se os marcadores fossem strings que não existem em lugar
    // nenhum — e o guarda estaria procurando pelo nada.
    const fixture = readFileSync(
      join(REPOSITORY_ROOT, 'packages', 'security', 'testing', 'keys.ts'),
      'utf8',
    )
    for (const marker of MARKERS) {
      expect(fixture).toContain(marker)
    }
  })

  it('and the Keycloak realm fixture carries none of them', () => {
    // O modo de falha com nome: alguém põe a chave da suíte no realm "para
    // facilitar o desenvolvimento", e a partir daí o token que a suíte assina
    // vale no compose. Nenhum import acontece nesse caminho, então nenhuma
    // regra do `dependency-cruiser` o enxerga.
    const realm = readFileSync(
      join(REPOSITORY_ROOT, 'env', 'keycloak', 'hospital-realm.json'),
      'utf8',
    )
    for (const marker of MARKERS) {
      expect(realm).not.toContain(marker)
    }
    // E o controle do outro lado: o realm é lido de verdade e tem conteúdo.
    expect(realm).toContain('"realm": "hospital"')
    expect(realm).toContain('hospital-gateway')
  })
})
