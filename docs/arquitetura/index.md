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
| 3 | Estilo arquitetural | **Pronto** — reaberto e fechado na Fase 2, com a comparação entre as duas variantes medida e o ADR-002 publicado | 0, 2 |
| 4 | Plataforma tecnológica | **Pronto** | 0 |
| 5 | Visualização lógica | **Pronto** — reaberto e fechado na Fase 4 com o modelo de leitura, que é um componente lógico de tipo novo: o primeiro que só lê | 1, 2, 3, 4 |
| 6 | Topologia física | **Pronto** — ganhou uma linha na Fase 4, com o quinto processo construído | 3, 4 |
| 7 | Persistência | **Pronto** — reaberto e fechado na Fase 4 com as quatro tabelas do schema `readmodel`, o último que ainda estava vazio desde a Fase 0 | 1, 2, 3, 4 |
| 8 | Apresentação | Não escrito | 5 |
| 9 | Segurança | **Pronto** | 3 |
| 10 | Interoperabilidade | **Pronto** | 3 |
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
  build.** **Acrescentado na Fase 3**, quando o passo 6 nasceu — era a condição
  que faltava, e está escrita aqui desde a Fase 0. Ele cruza nos DOIS sentidos:
  um serviço citado no passo 6 que não exista no compose é vermelho, e um
  serviço do compose que o passo 6 não cite também é — a segunda direção é a
  que pega o modo de falha real, que é o documento ficar para trás quando um
  container novo entra.
- **Nenhum serviço pode alcançar a sequência da saga.** Acrescentado na Fase 2,
  em `.dependency-cruiser.js`, por alcançabilidade sobre o grafo de imports —
  e é ele que torna verificável a afirmação central do passo 3, de que a
  coreografia e a orquestração diferem em quem decide a ordem.
- **O compilador lê todo diretório que contém TypeScript.** Acrescentado na
  Fase 1, em `scripts/typescript-coverage.spec.ts`, porque o `include` do
  `tsconfig.json` tinha ficado para trás e os dois serviços inteiros passaram
  pelo `yarn build` sem serem lidos.
