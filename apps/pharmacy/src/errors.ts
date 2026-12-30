// Os erros da Farmácia, em inglês como toda mensagem de erro do projeto.
//
// Eles existem como CLASSES e não como strings porque dois consumidores
// precisam distingui-los sem ler texto: o servidor gRPC, que os traduz em
// código de status, e o servidor REST, que os traduz em código HTTP. Comparar
// mensagem é como uma tradução passa a depender de redação.

export class InsufficientStock extends Error {
  constructor(
    readonly medicationId: string,
    readonly requested: number,
    readonly available: number,
  ) {
    super(`${medicationId} has ${available} unit(s) available and ${requested} were requested`)
    this.name = 'InsufficientStock'
  }
}

export class UnknownMedication extends Error {
  constructor(readonly medicationId: string) {
    super(`${medicationId} is not a stock item of this pharmacy`)
    this.name = 'UnknownMedication'
  }
}

export class UnknownReservation extends Error {
  constructor(readonly reservationId: string) {
    super(`${reservationId} is not a reservation of this pharmacy`)
    this.name = 'UnknownReservation'
  }
}

export class ReservationAlreadyConsumed extends Error {
  constructor(readonly reservationId: string) {
    super(
      `${reservationId} was already consumed by a dispensation. A reservation holds stock once ` +
        'and is spent once.',
    )
    this.name = 'ReservationAlreadyConsumed'
  }
}

/**
 * A reserva não está `held`.
 *
 * `consumed` significa que S3 terminou e C3 ainda não rodou — soltar agora
 * devolveria à prateleira unidades que já saíram dela. `released` significa
 * que a compensação já rodou, e chegar aqui com ela seria o inbox ter falhado.
 * As duas são recusas de regra, não de infraestrutura: tentar de novo dá o
 * mesmo resultado.
 */
export class ReservationNotHeld extends Error {
  constructor(
    readonly reservationId: string,
    readonly status: string,
  ) {
    super(`${reservationId} is ${status} and only a held reservation can be released`)
    this.name = 'ReservationNotHeld'
  }
}

export class UnknownDispensation extends Error {
  constructor(readonly dispensationId: string) {
    super(`${dispensationId} is not a dispensation of this pharmacy`)
    this.name = 'UnknownDispensation'
  }
}

export class DispensationAlreadyCancelled extends Error {
  constructor(readonly dispensationId: string) {
    super(`${dispensationId} was already cancelled; a dispensation is undone once`)
    this.name = 'DispensationAlreadyCancelled'
  }
}
