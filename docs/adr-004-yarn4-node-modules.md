# ADR-004 — Yarn 4 com `nodeLinker: node-modules`, e não PnP

**Situação:** aceita · **Data:** 30/12/2026 · **Fase:** 3 (marco `m3`)
**Substitui:** nada · **Afeta:** `.yarnrc.yml`, `Dockerfile`,
`docs/arquitetura/04-plataforma-tecnologica.md`

---

## Contexto

A §2.5 do spec do portfólio pede, nominalmente, que esta decisão **more neste
repositório**. Ela é transversal — os quatro repositórios usam Yarn —, e este é
o único que tem monorepo de verdade, com seis pacotes de workspace, cinco
processos e um `Dockerfile`.

O Yarn 4 oferece três estratégias de instalação:

| `nodeLinker` | O que faz |
|---|---|
| `pnp` | Sem `node_modules`. Um mapa (`.pnp.cjs`) resolve cada import, e o Yarn intercepta a resolução do Node |
| `pnpm` | `node_modules` com links simbólicos para um armazém único |
| `node-modules` | `node_modules` por cópia, como o npm sempre fez |

O PnP é a opção que o Yarn recomenda, e ela é melhor em quase tudo o que se
mede: instalação mais rápida, sem a árvore de milhares de diretórios, e —
a propriedade que importa de verdade — **dependências fantasma são
impossíveis**. Em `node_modules`, um pacote que não está no seu `package.json`
mas foi içado para a raiz pode ser importado, e funciona até o dia em que
alguém remove o pacote que o trouxe.

Então esta decisão não é "PnP é ruim". É uma escolha **contra a opção
tecnicamente superior**, e por isso ela precisa de um ADR em vez de uma linha
de configuração.

---

## Decisão

**`nodeLinker: node-modules`.**

O motivo é um só, e é concreto: **este repositório roda TypeScript sem passo de
build.** O Node carrega os `.ts` por um require-hook do swc
(`tools/swc-register.cjs`), e o vitest os transpila pelo Vite. Não há `dist/`,
não há `tsc` emitindo, e o arquivo que roda dentro do container é o mesmo que o
leitor abre no editor.

Essa decisão — que é anterior a esta e vale para o repositório inteiro — colide
de frente com o PnP em três pontos:

1. **O require-hook resolve módulos pelo resolvedor do Node.** O PnP substitui
   esse resolvedor por um mapa próprio, instalado por um `require` de
   `.pnp.cjs` antes de qualquer outra coisa. Dois ganchos disputando a
   resolução de módulo é a classe de problema que se descobre num
   `ERR_MODULE_NOT_FOUND` sem pilha útil, e o repositório já gastou uma rodada
   com exatamente esse tipo de erro no `dependency-cruiser` (ver
   `scripts/depcruise-runner.mjs`).

2. **Ferramentas que leem o disco em vez de perguntar ao resolvedor.** O
   `dependency-cruiser` cruza o grafo de imports; o `@grpc/proto-loader` lê um
   `.proto` por caminho; o `@apollo/server` lê um SDL por caminho; o
   `scripts/domain-origin.ts` compara arquivos byte a byte com um repositório
   irmão. Sob PnP, os pacotes vivem dentro de arquivos ZIP e os caminhos só
   existem através da camada de compatibilidade. Nada disso é impossível — é
   configurável —, e configurar quatro ferramentas para um ganho que não
   aparece neste repositório é complexidade acidental.

3. **A imagem Docker instala dependências nativas.** O `@swc/core` é
   dependência de **runtime** aqui (sem ele o container não interpreta
   TypeScript), e ele tem binário por plataforma. O `Dockerfile` roda
   `yarn install --immutable` dentro do Alpine para pegar o binário `linux-musl`
   — e isso só funciona porque `.yarnrc.yml` declara `supportedArchitectures`.
   É uma engrenagem a mais que já custou atenção; somar a ela a camada de
   descompressão do PnP não paga.

**A regra do projeto que decide o empate** está escrita desde o
`api-styles-lab`: *"resolver sem o pacote, nunca rebaixar o TypeScript"*. A
versão local dela é a mesma — **quando uma ferramenta e uma decisão de
arquitetura colidem, quem sai é a ferramenta**, não a decisão. A decisão aqui é
"TypeScript sem passo de build"; a ferramenta é o PnP.

---

## Consequências

### O que se perde, e é preciso dizer qual é o preço

**Dependências fantasma voltam a ser possíveis.** Com `node_modules` içado, um
import de um pacote que não está no `package.json` do workspace resolve, e o
build fica verde. O modo de falha é o pior tipo: funciona por meses e quebra
quando outro pacote muda.

**A mitigação existe e é verificável**, e por isso o preço é aceitável:

- **`scripts/check-dependency-versions.ts`** varre todos os `package.json` do
  workspace e **falha se a mesma dependência aparecer em duas versões**. Ele
  tem lista de exceções explícita e fixture negativa. Uma dependência fantasma
  içada de uma versão diferente aparece aqui.
- **`.dependency-cruiser.js`** proíbe, por alcançabilidade e com fixture
  negativa para cada regra, o domínio importar biblioteca, um serviço importar
  outro, a mensageria conhecer o domínio, um serviço alcançar a sequência da
  saga, um spec de compensação alcançar o barramento em processo, e código de
  produção alcançar o emissor de teste. Nenhuma dessas é uma regra sobre
  *versão*; todas são sobre *quem alcança quem*, que é a metade do problema que
  o PnP também resolveria.
- **`yarn build` é um `tsc --noEmit` só, sobre todos os workspaces de uma vez.**
  Um import de pacote não declarado ainda resolve — mas um import de um pacote
  do workspace que não está no `package.json` do consumidor não compila do lado
  do tipo.

O que **não** está coberto: um pacote de terceiros içado e importado sem
declaração, na mesma versão. Esse caso passa, e está dito aqui.

**A árvore de `node_modules` é grande e lenta de instalar.** É um custo de
máquina de desenvolvimento e de CI, e ele é real. Com uma instalação por
build e cache de camada no Docker, ele não aparece no caminho que importa.

### O que se ganha

- **Um resolvedor só** — o do Node — entre o require-hook do swc, o vitest, o
  `dependency-cruiser`, o `@grpc/proto-loader`, o `@apollo/server` e o script
  de deriva de domínio.
- **Caminhos de verdade no disco.** `packages/contracts/proto/pharmacy.proto` e
  `packages/contracts/graphql/laboratory.graphql` são lidos em **runtime**, por
  caminho, e o `Dockerfile` precisa copiá-los. A falha de não copiar aparece no
  **boot**, dentro do container — uma lição que o plano do gRPC do repositório
  irmão já cobrou uma vez e que a Fase 3 repetiu com o SDL. Sob PnP, esse
  diagnóstico teria uma camada a mais.
- **Previsibilidade para quem lê.** O repositório é portfólio: alguém abre,
  roda `yarn install`, e tudo se comporta como um projeto Node comum.

### Por que Yarn, e não npm ou pnpm

A §7.7 escolheu Yarn Workspaces porque **é a ferramenta que a própria ementa
cita** (Módulo 1, Unidade 3). Esta decisão não reabre aquela: ela escolhe
apenas qual `nodeLinker` o Yarn usa.

E os dois ganhos que a disciplina atribui ao monorepo ficam **verificáveis** em
vez de afirmados, o que é independente do linker:

1. **Alterar um contrato e os consumidores no mesmo commit.** O `yarn build` é
   um `tsc` só cruzando todos os workspaces; um consumidor esquecido quebra o
   build. `scripts/monorepo-gains.spec.ts` confere contra a HISTÓRIA do git que
   o commit citado no README existe e tocou o contrato e os consumidores.
2. **Versão uniforme de dependência de terceiros.** O guarda citado acima.

---

## Alternativas consideradas

### `nodeLinker: pnp`

**Rejeitada**, pelos três pontos da seção "Decisão". É a opção tecnicamente
superior em isolamento de dependências, e o que a derruba aqui é a interação
com "TypeScript sem passo de build" — uma decisão mais antiga e mais central.

**O gatilho para revê-la** é nominal: o dia em que este repositório passar a
ter passo de build (`tsc` emitindo para `dist/`, ou um empacotador). Com o
require-hook fora do caminho, o argumento 1 some, o 2 vira configuração e o 3
fica. Nesse dia o PnP volta a ser a escolha certa.

### `nodeLinker: pnpm` (links simbólicos para um armazém)

**Rejeitada, e é a mais próxima de ser aceita.** Ela resolve a maior parte do
problema de dependência fantasma sem trocar o resolvedor do Node — os links
simbólicos são caminhos de verdade. O que a derrubou foi o Docker: links
simbólicos atravessando camadas de imagem e o volume de build no Windows são
uma superfície de problema a mais num `Dockerfile` que já tem o caso do binário
nativo. **O gatilho para revê-la é menor que o do PnP**: basta a árvore de
`node_modules` começar a doer, no CI ou no build da imagem.

### npm workspaces

**Rejeitada por fidelidade à ementa.** O Yarn Workspaces é o que a disciplina
cita, e trocá-lo exigiria justificar a troca em vez de justificar a escolha.

---

## Como verificar esta decisão

```bash
cat .yarnrc.yml                      # nodeLinker: node-modules, e o porquê ao lado
yarn install --immutable             # falha se package.json e yarn.lock discordarem
yarn check:dependency-versions       # nenhuma dependência em duas versões
yarn lint:deps                       # as dez regras de dependência, com as fixtures
yarn build                           # um tsc --noEmit sobre todos os workspaces
yarn test scripts/dependency-versions.spec.ts scripts/monorepo-gains.spec.ts
```

O último exercita os dois guardas que são a mitigação declarada acima,
**incluindo as fixtures negativas**: um par de manifestos com a mesma
dependência em versões diferentes, sobre o qual o guarda TEM de falhar.
