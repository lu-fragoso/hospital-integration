// O único pedaço de ESM puro dos guardas, e ele existe por um motivo mecânico
// que vale escrever por extenso para ninguém "simplificar" isto de volta.
//
// `dependency-cruiser` 18 é ESM-only: o `package.json` dele só declara
// `exports.import`. O repositório roda TypeScript pelo require-hook do swc
// (`tools/swc-register.cjs`), que emite CommonJS — e o swc converte
// `await import('x')` em `require('x')`. O resultado é
// `No "exports" main defined`, verificado no repositório irmão em vez de
// suposto.
//
// Então o guarda chama ESTE arquivo num processo filho e lê JSON do stdout.
// Assim `scripts/dependency-rules.ts` continua sendo um módulo síncrono e
// normal, chamável tanto do vitest quanto do `yarn lint:deps`.
//
// POR QUE `baseDir` E NÃO `cwd`: as regras são ancoradas em `^packages/...` e
// `^scripts/fixtures`. Para que uma fixture negativa seja avaliada pelas MESMAS
// regras que o repositório real, os caminhos dela precisam começar nesses
// prefixos — e `baseDir` é a opção que faz o depcruise cruzar e reportar a
// partir de outro diretório. Nenhuma regra é reescrita, copiada ou relaxada
// para a fixture: o `ruleSet` abaixo é o objeto que está em
// `.dependency-cruiser.js`, lido do disco.
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { cruise } from 'dependency-cruiser'
import extractTsConfig from 'dependency-cruiser/config-utl/extract-ts-config'

const [, , baseDirectoryArgument, repositoryRootArgument, ...entryArguments] = process.argv

if (!baseDirectoryArgument || !repositoryRootArgument) {
  process.stderr.write('usage: node depcruise-runner.mjs <baseDir> <repositoryRoot> [entry...]\n')
  process.exit(2)
}

const entries = entryArguments.length > 0 ? entryArguments : ['.']
const repositoryRoot = resolve(repositoryRootArgument)
const baseDirectory = resolve(baseDirectoryArgument)

const require = createRequire(resolve(repositoryRoot, 'package.json'))
/** @type {import('dependency-cruiser').IConfiguration} */
const configuration = require(resolve(repositoryRoot, '.dependency-cruiser.js'))

// O mesmo tsconfig que o repositório usa. Ele entra porque
// `tsPreCompilationDeps` depende do compilador do TypeScript para enxergar
// import `type`-only — e import de tipo CONTA como violação aqui: um tipo que
// atravessa a fronteira é a fronteira sendo atravessada.
const tsConfig = extractTsConfig(resolve(repositoryRoot, 'tsconfig.json'))

const result = await cruise(
  entries,
  {
    ...configuration.options,
    ruleSet: { forbidden: configuration.forbidden ?? [] },
    baseDir: baseDirectory,
    outputType: 'json',
    validate: true,
  },
  undefined,
  { tsConfig },
)

const parsed =
  typeof result.output === 'string'
    ? /** @type {import('dependency-cruiser').ICruiseResult} */ (JSON.parse(result.output))
    : result.output

// AS ARESTAS QUE NÃO RESOLVERAM, e por que elas saem daqui.
//
// Uma dependência que o resolvedor não encontra NÃO ENTRA NO GRAFO — e uma
// regra cujo alvo não está no grafo nunca dispara, que é o pior defeito que
// este repositório reconhece. Aconteceu de verdade na Fase 2: o resolvedor do
// `dependency-cruiser` não lê o campo `exports` do `package.json`, e o import
// `@hospital/messaging/in-process` ficava sem resolver. A regra que proíbe os
// specs de compensação de alcançá-lo passava verde SOBRE A VIOLAÇÃO.
//
// Agora cada especificador DO WORKSPACE que não resolve é reportado, e
// `scripts/dependency-rules.spec.ts` falha se houver algum.
//
// O ESCOPO É O WORKSPACE — `@hospital/*` e caminhos relativos — e não o
// ecossistema inteiro. Dois pacotes de terceiros (`unplugin-swc` e o
// `config-utl` do próprio `dependency-cruiser`) são ESM com `exports` e não
// resolvem pelo mesmo motivo; eles não são alvo de regra nenhuma, e exigir que
// resolvam transformaria este guarda num aviso que alguém desliga. O que as
// regras deste repositório proíbem está todo dentro do workspace.
/** @param {string} specifier */
const isWorkspaceSpecifier = (specifier) =>
  specifier.startsWith('@hospital/') || specifier.startsWith('.') || specifier.startsWith('/')

const unresolved = parsed.modules.flatMap((module) =>
  (module.dependencies ?? [])
    .filter((dependency) => dependency.couldNotResolve === true)
    .filter((dependency) => isWorkspaceSpecifier(dependency.module))
    .map((dependency) => ({ from: module.source, module: dependency.module })),
)

process.stdout.write(
  JSON.stringify({
    modules: parsed.modules.map((module) => module.source).sort(),
    unresolved: unresolved.sort((left, right) =>
      `${left.from}|${left.module}`.localeCompare(`${right.from}|${right.module}`),
    ),
    violations: (parsed.summary.violations ?? [])
      .map((violation) => ({ rule: violation.rule.name, from: violation.from, to: violation.to }))
      .sort((left, right) =>
        `${left.rule}|${left.from}|${left.to}`.localeCompare(`${right.rule}|${right.from}|${right.to}`),
      ),
  }),
)
