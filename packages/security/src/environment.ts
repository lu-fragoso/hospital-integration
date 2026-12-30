// O tipo do ambiente, declarado aqui e não importado de `@hospital/persistence`.
//
// Ele é estruturalmente o mesmo (`Readonly<Record<string, string | undefined>>`),
// e a duplicação de UMA linha é mais barata do que a alternativa: fazer o
// pacote de segurança depender do de persistência para pegar um alias de tipo
// faria o gateway carregar driver de banco e runner de migration por causa de
// uma linha. `packages/security` depende de `@hospital/messaging` e de mais
// nada do workspace — é o que permite a um serviço importar só a política sem
// arrastar o resto.
export type Environment = Readonly<Record<string, string | undefined>>
