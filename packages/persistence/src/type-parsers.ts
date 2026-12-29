// COMO O DRIVER CONVERTE DOIS TIPOS DO POSTGRES, decidido aqui e não por
// default.
//
// `pg` traz parsers próprios, e dois deles mudariam o significado do dado
// deste repositório em silêncio:
//
// 1. `date` (OID 1082) vira um `Date` de JavaScript à MEIA-NOITE LOCAL. Mas
//    `issued_on` é um DIA DE CALENDÁRIO, não um instante: a data de emissão de
//    uma receita é a mesma em Belém e em Brasília. Com o parser padrão, uma
//    máquina a oeste de Greenwich lê `2026-01-02` e devolve um instante que,
//    convertido de volta para ISO, é `2026-01-01`. O dia anda, e anda só em
//    algumas máquinas — que é a forma mais cara de um bug aparecer. Aqui o
//    `date` volta como o TEXTO que o Postgres escreveu.
//
// 2. `numeric` (OID 1700) é deixado como está — TEXTO — de propósito, e é por
//    isso que `max_daily_dose` e `dose_amount` são `string` nas interfaces de
//    banco. `numeric` é decimal exato e `number` é binário: converter no
//    driver, para toda coluna numérica do sistema, trocaria exatidão por
//    conveniência num lugar que ninguém revisa. A conversão acontece no
//    repositório, explícita, onde o valor vira dose.
//
// A função é IDEMPOTENTE e chamada por todo caminho que abre conexão. Chamá-la
// de um só lugar funcionaria enquanto houvesse um só lado; com `connectAs` e
// `poolAs` abrindo conexões por caminhos diferentes, "alguém importou o módulo
// primeiro" não é garantia que se possa escrever num teste.
import { types } from 'pg'

const DATE_OID = 1082

let configured = false

export function configurePostgresTypeParsers(): void {
  if (configured) return
  types.setTypeParser(DATE_OID, (value: string) => value)
  configured = true
}
