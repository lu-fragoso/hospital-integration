// OS LITERAIS DO SEED QUE OUTRA FASE VAI CONSUMIR.
//
// Este arquivo existe por um motivo só: tirar da prosa das migrations o número
// que torna "estoque deliberadamente insuficiente" uma afirmação verificável.
// Enquanto ele fosse apenas um comentário em SQL, um `UPDATE` futuro poderia
// tornar o estoque suficiente sem nada ficar vermelho, e o insumo da
// compensação da Fase 2 desapareceria em silêncio.
//
// `seed.spec.ts` lê o banco DE VERDADE e assere a desigualdade entre os dois
// números abaixo. A falha construída está lá: subir o estoque para a demanda
// deixa o teste vermelho.

/** O medicamento que a Farmácia não tem em quantidade suficiente. */
export const INSUFFICIENT_STOCK_MEDICATION = 'MED-00003'

/**
 * Quantas unidades existem na prateleira. Literal aqui e literal na migration
 * `007-pharmacy-fulfilment.sql`; o teste compara os dois contra o banco, de
 * modo que editar um lado sem o outro fica vermelho.
 */
export const INSUFFICIENT_STOCK_ON_HAND = 1

/**
 * Quantas unidades o cenário de compensação da FASE 2 vai pedir.
 *
 * Ele não é pedido por nada nesta fase — não há saga, não há compensação, e
 * nenhum caminho da Fase 1 prescreve `MED-00003`. O número está aqui porque o
 * plano diz que o insumo da compensação NASCE NA FASE 1, e um insumo sem a
 * demanda contra a qual ele é insuficiente é só um estoque baixo.
 */
export const INSUFFICIENT_STOCK_DEMAND = 5

/** O medicamento a que `PAT-0002` é alérgico — a fixture de R1. */
export const ALLERGY_MEDICATION = 'MED-00004'

/** O paciente alérgico, e o ingrediente a que ele é alérgico. */
export const ALLERGIC_PATIENT = 'PAT-0002'
export const ALLERGY_INGREDIENT = 'ING-0004'

/**
 * O par de ingredientes com interação GRAVE — a fixture de R2.
 *
 * Ordenado, como o `CHECK (one_ingredient < other_ingredient)` da migration
 * exige: o agregado ordena antes de consultar o catálogo, e o banco impõe que
 * só exista uma ordem gravada.
 */
export const SEVERE_INTERACTION_PAIR = ['ING-0001', 'ING-0002'] as const

/** O plano de saúde cujo formulário cobre todos os ingredientes do seed. */
export const SEEDED_HEALTH_PLAN = 'PLN-0001'
