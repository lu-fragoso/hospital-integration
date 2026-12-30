// O QUE UM GUARDA DE VARREDURA PRECISA ANTES DE VARRER: tirar os comentários.
//
// Dois guardas deste repositório leem o CÓDIGO procurando uma construção
// proibida: o do relógio único (`packages/messaging/src/clock.spec.ts`), que
// procura leitura de relógio, e o do injetor de falha
// (`packages/saga/fault-injection/fault-injection.spec.ts`), que procura
// sorteio e temporizador.
//
// OS DOIS TÊM O MESMO PROBLEMA, e ele é engraçado de um jeito que custa tempo:
// os arquivos que eles protegem EXPLICAM a proibição, e a explicação cita a
// construção proibida por extenso. Uma varredura que lesse o comentário
// ficaria vermelha sobre a própria proibição, e a correção óbvia seria apagar
// o comentário — perdendo exatamente a parte que valia.
//
// Então a varredura tira os comentários antes. A função mora AQUI, e não
// dentro de um dos dois specs, porque um spec importando outro spec é como um
// deles passa a rodar duas vezes e o outro deixa de rodar quando é renomeado.
//
// O `(^|[^:])` ANTES DO `//` NÃO É CAPRICHO: sem ele, `https://exemplo` seria
// cortado no meio e um `Date.now()` depois de uma URL na mesma linha
// escaparia da varredura. `clock.spec.ts` tem o controle que prova isso.

export function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\r\n]*/g, '$1 ')
}
