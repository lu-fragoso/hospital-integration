// O TIPO DO EXECUTOR, nomeado uma vez.
//
// `packages/messaging` grava no outbox e no inbox DENTRO da transação de quem
// o chama — é o que "outbox transacional" significa, e é a diferença entre
// este padrão e "publicar depois de gravar e torcer". Então nenhuma função
// daqui abre transação: todas recebem o executor da transação do chamador.
//
// POR QUE O TIPO VEM DE `Parameters<...>` E NÃO DE UM NOME IMPORTADO. O tipo
// que o Kysely aceita em `sql`...`.execute(x)` é `QueryExecutorProvider`, e
// ele está marcado `@internal` na biblioteca. Derivá-lo da assinatura pública
// do `RawBuilder` dá exatamente o mesmo tipo sem depender de um nome que a
// biblioteca declara como privado — se ele mudar, isto quebra na compilação,
// que é onde se quer descobrir.
//
// POR QUE AS CONSULTAS DAQUI SÃO `sql` CRU E NÃO O CONSTRUTOR TIPADO. As
// tabelas `outbox` e `inbox` existem em DOIS schemas, com dois donos. As
// interfaces de banco dos dois serviços são tipos diferentes, e o parâmetro
// `DB` do `Kysely<DB>` é invariante: uma função genérica sobre as duas exigiria
// um cast na fronteira. `sql` cru com parâmetros ligados atravessa os dois sem
// cast nenhum, e o nome não qualificado resolve pelo `search_path` do role —
// que é o mesmo mecanismo que já impede uma consulta esquecida de atravessar a
// fronteira.
import type { RawBuilder } from 'kysely'

export type SqlExecutor = Parameters<RawBuilder<unknown>['execute']>[0]
