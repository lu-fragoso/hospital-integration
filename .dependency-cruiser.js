'use strict'

// AS REGRAS DE DEPENDÊNCIA DO MONOREPO, como configuração e não como acordo.
//
// Um acordo sobre quem pode importar quem sobrevive até a primeira pressa.
// Estas quatro regras são o que resta do acordo depois dela — e cada uma tem
// uma fixture negativa em `scripts/fixtures/depcruise/` sobre a qual ela TEM
// de disparar, porque **um conjunto de regras que não proíbe nada passa 100% e
// sempre vai passar**. O repositório irmão encontrou exatamente essa falha
// dentro da própria configuração dele, e por isso ela é verificada aqui desde
// o primeiro commit em vez de depois.
//
// `doNotFollow` E NÃO `exclude` PARA `node_modules`, e a distinção custou uma
// rodada no irmão: `exclude` apaga os pacotes do GRAFO, e com isso a regra que
// proíbe o domínio de importar biblioteca não teria como disparar nunca — o
// import simplesmente não existiria no resultado. `doNotFollow` mantém a
// aresta e só não entra no pacote.
//
// AS DUAS REGRAS DA FASE 2 estão no fim da lista e são DE ALCANÇABILIDADE
// (`reachable: true`), não de import direto. A diferença é a coisa inteira:
// uma regra de import direto é contornada por um barril no meio do caminho, e
// um barril no meio do caminho é exatamente como um serviço passaria a
// conhecer a sequência sem que nada ficasse vermelho. Por isso os dois alvos
// saíram dos índices dos seus pacotes e entraram em SUBCAMINHOS declarados —
// `@hospital/saga/orchestration` e `@hospital/messaging/in-process`. Com o
// barril limpo, a regra de alcançabilidade é verdadeira sobre o código real e
// continua sendo vermelha sobre a fixture.

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'domain-is-pure',
      comment:
        'O domínio é PORTADO do clean-vs-ddd e tem de continuar sendo o mesmo código: sem ' +
        'framework, sem driver de banco, sem outro pacote do workspace. Um import aqui faria ' +
        'o guarda de deriva (scripts/check-domain-origin.ts) ficar vermelho no arquivo inteiro, ' +
        'mas esta regra falha ANTES e dizendo o que foi importado.',
      severity: 'error',
      from: { path: '^packages/domain/src', pathNot: '\\.spec\\.ts$' },
      to: { pathNot: '^packages/domain/src' },
    },
    {
      name: 'contracts-are-the-floor',
      comment:
        'Contratos são a camada mais baixa do workspace: todo mundo pode depender deles e eles ' +
        'não dependem de ninguém daqui. Um contrato que importasse o domínio obrigaria qualquer ' +
        'consumidor do contrato a carregar o domínio junto.',
      severity: 'error',
      from: { path: '^packages/contracts' },
      to: { path: '^packages/(domain|persistence)' },
    },
    {
      name: 'persistence-does-not-define-the-domain',
      comment:
        'A persistência expõe conexão, roles e migrations. Mapear linha para agregado é trabalho ' +
        'do serviço, na Fase 1 — se a persistência conhecesse o domínio, o schema passaria a ser ' +
        'escrito a partir dele e a separação por serviço viraria um detalhe de ORM.',
      severity: 'error',
      from: { path: '^packages/persistence' },
      to: { path: '^packages/domain' },
    },
    {
      name: 'services-do-not-import-each-other',
      comment:
        'Um serviço importando o outro é o atalho que apaga a fronteira. O compilador passaria ' +
        'a aceitar uma chamada que, em produção, atravessa rede, processo e role de banco — e a ' +
        'quinta armadilha do plano ("a saga que não distribui nada") entraria pela porta da ' +
        'frente. A comunicação entre serviços é gRPC e broker, nunca import. O `$1` casa o nome ' +
        'do serviço de origem, de modo que a regra já vale para o laboratório e o gateway das ' +
        'fases seguintes sem precisar de uma linha nova.',
      severity: 'error',
      from: { path: '^apps/([^/]+)/' },
      to: { path: '^apps/', pathNot: '^apps/$1/' },
    },
    {
      name: 'messaging-does-not-know-the-domain',
      comment:
        'O outbox e o inbox transportam ENVELOPE, não agregado. Se a mensageria conhecesse o ' +
        'domínio, o formato de fio passaria a ser derivado do modelo, e renomear um campo de ' +
        'uma classe quebraria consumidores já implantados — que é precisamente o que o envelope ' +
        'versionado de `packages/contracts` existe para impedir.',
      severity: 'error',
      from: { path: '^packages/messaging' },
      to: { path: '^packages/domain' },
    },
    {
      name: 'services-do-not-import-the-benchmark',
      comment:
        'O benchmark da §7.3 REINICIA O BANCO: ele apaga prescrições, rebobina sequências e ' +
        'esvazia filas. Um serviço que o importasse levaria esse botão para dentro do processo ' +
        'que atende requisição, e um import transitivo bastaria para alguém apertá-lo.',
      severity: 'error',
      from: { path: '^apps/' },
      to: { path: '^benchmark/' },
    },
    {
      name: 'only-the-orchestrator-knows-the-sequence',
      comment:
        'A SEQUENCIA DOS QUATRO PASSOS E DAS TRES COMPENSACOES mora em ' +
        'packages/saga/orchestration/ e e o que distingue as duas variantes da §7.2. Um servico ' +
        'que a alcancasse saberia a ordem inteira, e a coreografia passaria a ser a orquestracao ' +
        'com outro nome: a comparacao "quem precisa conhecer quem" perderia o sentido. A regra e ' +
        'de ALCANCABILIDADE porque o caminho real nao seria um import direto, e sim um barril ' +
        'reexportando o mediador. O unico que pode e apps/orchestrator, cujo trabalho E conhecer ' +
        'a ordem.',
      severity: 'error',
      from: { path: '^(apps|packages/saga/choreography)/', pathNot: '^apps/orchestrator/' },
      to: { path: '^packages/saga/orchestration/', reachable: true },
    },
    {
      name: 'compensation-specs-do-not-use-the-in-process-bus',
      comment:
        'A decisao D4 do plano: "NENHUM teste de compensacao, de idempotencia ou de ordenacao ' +
        'pode usar o adaptador em processo". Coreografia sobre barramento em processo nao e o ' +
        'padrao Broker — e chamada de funcao, sem reentrega, sem recusa e sem dead-letter —, e um ' +
        'teste de compensacao que passasse por la provaria que uma funcao chama outra. A regra e ' +
        'de alcancabilidade pelo mesmo motivo da anterior: o caminho seria um helper no meio.',
      severity: 'error',
      // Duas alternativas sem quantificador aninhado: o `dependency-cruiser`
      // roda `safe-regex` sobre cada padrão e recusa `(.*/)?`, que é a forma
      // que convidaria a um retrocesso exponencial.
      from: { path: '^packages/saga/compensation/|^packages/saga/[^/]+/compensation/' },
      to: { path: '^packages/messaging/in-process/', reachable: true },
    },
    {
      name: 'nothing-outside-tests-uses-the-test-issuer',
      comment:
        'O plano da Fase 3 e explicito: "o par de chaves de teste do emissor local e fixture ' +
        'declarada, vive sob packages/security/testing/ e o CI falha se for referenciada fora de ' +
        'configuracao de teste". O modo de falha que isto impede e concreto: um atalho que ' +
        'importasse a chave de fixture em codigo de producao faria o gateway aceitar, no compose, ' +
        'tokens que a suite assina — e as duas raizes de confianca, que trust-roots.spec.ts prova ' +
        'serem diferentes, teriam virado uma. A regra e de ALCANCABILIDADE: o caminho real nao ' +
        'seria um import direto, e sim um barril reexportando o emissor, e e por isso que ' +
        '@hospital/security/testing e um SUBCAMINHO e nao parte do indice. O que pode alcancar: ' +
        'os .spec.ts, as bancadas sob */testing/, scripts/ (bancada, e o Dockerfile nao a copia) ' +
        'e e2e/.',
      severity: 'error',
      from: { pathNot: '\.spec\.ts$|/testing/|^scripts/|^e2e/' },
      to: { path: '^packages/security/testing/', reachable: true },
    },
    {
      name: 'nothing-imports-the-fixtures',
      comment:
        'As fixtures negativas existem para FALHAR num guarda. Importá-las de código de verdade ' +
        'traria para dentro do repositório justamente o que elas demonstram estar errado.',
      severity: 'error',
      from: { pathNot: '^scripts/fixtures' },
      to: { path: '^scripts/fixtures' },
    },
  ],
  options: {
    // Ver o comentário do topo: `exclude` apagaria os pacotes do grafo e
    // `domain-is-pure` deixaria de poder disparar.
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    combinedDependencies: true,
    // `siblings/` é onde o CI deposita os repositórios irmãos para conferir a
    // rastreabilidade. Cruzá-los seria aplicar as regras DESTE repositório ao
    // código de outro, e um vermelho ali não diria nada sobre este workspace.
    exclude: { path: '(^|/)(\\.yarn|siblings)/' },
  },
}
