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
| 3 | Estilo arquitetural | **Pronto — reabre na Fase 2** quando as duas variantes de SAGA existirem | 0 |
| 4 | Plataforma tecnológica | **Pronto** | 0 |
| 5 | Visualização lógica | Não escrito | 1 (reabre na 4) |
| 6 | Topologia física | Não escrito | 3 |
| 7 | Persistência | Não escrito | 1 (reabre na 4) |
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
  build.** Entra quando o passo 6 existir, na Fase 3: hoje não há nome de
  serviço de aplicação para cruzar, e um guarda sobre lista vazia passa verde
  sem conferir nada.
