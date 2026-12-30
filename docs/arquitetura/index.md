# Documento de arquitetura — situação por passo

Os treze passos do Capítulo 12 do livro da disciplina, produzidos **durante** o
projeto e não no fim.

**Por que durante.** Os passos 1 a 4 são *entrada*: são as decisões que o código
obedece. Escritos no fim, seriam racionalização do que saiu. Os passos 5 a 10
descrevem componentes, e escritos no fim seriam reconstrução — que é como
diagrama e sistema começam a divergir. Cada um é escrito na fase que constrói
aquilo que ele descreve, e pode ser **reaberto** por uma fase posterior que
mude o que ele descreve. Os passos 11 a 13 julgam o conjunto e só fazem sentido
com o sistema inteiro à vista.

| # | Passo | Situação | Fase |
|---|---|---|---|
| 1 | Visualização de negócio | **Pronto** | 0 |
| 2 | Condutores arquiteturais | **Pronto** | 0 |
| 3 | Estilo arquitetural | **REABERTO na Fase 2.** As duas variantes de SAGA existem e rodam; o passo fecha quando a comparação entre elas estiver MEDIDA, junto com o ADR-002 | 0 |
| 4 | Plataforma tecnológica | **Pronto** | 0 |
| 5 | Visualização lógica | **REABERTO na Fase 2.** Um terceiro processo existe — o mediador — e um pacote novo, `packages/saga`, carrega os passos e as duas fiações. O passo é reescrito junto com o ADR-002, e reabre de novo na Fase 4 | 1 |
| 6 | Topologia física | Não escrito | 3 |
| 7 | Persistência | **REABERTO na Fase 2.** O schema `saga` e o `saga_log` dos três schemas nasceram aqui; o passo é reescrito junto com o ADR-002, e reabre de novo na Fase 4 | 1 |
| 8 | Apresentação | Não escrito | 5 |
| 9 | Segurança | Não escrito | 3 |
| 10 | Interoperabilidade | Não escrito | 3 |
| 11 | Manutenibilidade | Não escrito | 6 |
| 12 | Alocação de componentes a nós físicos | Não escrito | 6 |
| 13 | Provas de conceito | Não escrito | 6 |

**Isto desvia da §7.9 do spec**, que agrupa "passos 5–13" no Marco 5. Com a
produção durante, o Marco 5 passa a ser "passos 11 a 13, revisão de coerência e
fechamento". O desvio está declarado aqui para não ser descoberto como
incoerência.

## Guardas contra o documento descolar do sistema

Dois existem hoje, e o terceiro chega quando houver o que ele precisa cruzar:

- **Passo marcado `Pronto` não pode conter `TODO`.** Verificado por
  `scripts/architecture-document.spec.ts`.
- **Todo número nestes arquivos carrega âncora**, resolvendo em
  `docs/traceability.json` — mesmo dispositivo do README. Ver
  `scripts/prose-guard.ts`.
- **Passo que descreve componente ausente do `docker-compose.yml` é erro de
  build.** Entra quando o passo 6 existir, na Fase 3. Ele continua ausente, e a
  razão não mudou: são agora três processos no compose e três a citar, mas é o
  passo 6 — topologia física — que o plano manda cruzar, e ele é da Fase 3.
  Cruzar o passo 5 com o compose seria um guarda diferente do que o plano pede,
  escrito para o guarda existir.
- **Nenhum serviço pode alcançar a sequência da saga.** Acrescentado na Fase 2,
  em `.dependency-cruiser.js`, por alcançabilidade sobre o grafo de imports —
  e é ele que torna verificável a afirmação central do passo 3, de que a
  coreografia e a orquestração diferem em quem decide a ordem.
- **O compilador lê todo diretório que contém TypeScript.** Acrescentado na
  Fase 1, em `scripts/typescript-coverage.spec.ts`, porque o `include` do
  `tsconfig.json` tinha ficado para trás e os dois serviços inteiros passaram
  pelo `yarn build` sem serem lidos.
