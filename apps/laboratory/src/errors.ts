// Os erros do Laboratório, em inglês como toda mensagem de erro do projeto.
//
// Classes e não cadeias pelo mesmo motivo dos outros dois serviços: dois
// consumidores precisam distingui-los sem ler texto — o servidor REST, que os
// traduz em código HTTP, e o GraphQL, que os traduz em `extensions.code`.
// Comparar mensagem é como uma tradução passa a depender de redação.

export class UnknownExam extends Error {
  constructor(readonly examId: string) {
    super(`${examId} is not an exam of this laboratory`)
    this.name = 'UnknownExam'
  }
}

/**
 * O laudo já existe.
 *
 * "Resultado pronto" é um fato que acontece uma vez. A unicidade é do banco
 * (`reports.exam_id` é `UNIQUE`), e esta classe existe para que a recusa
 * chegue a quem chamou como `409` em vez de como violação de restrição.
 */
export class ExamAlreadyReported extends Error {
  constructor(
    readonly examId: string,
    readonly reportId: string,
  ) {
    super(`${examId} was already reported as ${reportId}; a result is issued once`)
    this.name = 'ExamAlreadyReported'
  }
}

/**
 * O laudo não mede o que o painel pede.
 *
 * Um laudo com um analito a menos seria um laudo incompleto; um laudo com um
 * analito a mais seria um laudo de outro painel. As duas são recusas de regra,
 * e a mensagem nomeia a diferença dos dois conjuntos porque quem chama precisa
 * saber qual dos dois casos é.
 */
export class MeasurementsDoNotMatchThePanel extends Error {
  constructor(
    readonly examId: string,
    readonly expected: readonly string[],
    readonly given: readonly string[],
  ) {
    super(
      `${examId} is a panel of [${expected.join(', ')}] and the report measures [${given.join(', ')}]`,
    )
    this.name = 'MeasurementsDoNotMatchThePanel'
  }
}

/** Um valor que não é decimal. O banco recusaria; esta classe recusa antes, com nome. */
export class MeasurementValueIsNotDecimal extends Error {
  constructor(
    readonly analyteCode: string,
    readonly value: string,
  ) {
    super(`the measurement of ${analyteCode} is "${value}", which is not a decimal number`)
    this.name = 'MeasurementValueIsNotDecimal'
  }
}
