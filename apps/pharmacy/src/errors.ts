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
    super(
      `${medicationId} has ${available} unit(s) available and ${requested} were requested. ` +
        'Nothing in this phase compensates for it: the command simply fails.',
    )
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
