// Os erros do Prontuário, em inglês como toda mensagem de erro do projeto.
//
// Eles são de CONTEXTO INCOMPLETO, nunca de regra clínica: regra clínica é do
// agregado portado, e sai de lá como `PrescriptionRejected` ou
// `InvariantViolation`. A separação importa porque as duas famílias têm
// respostas HTTP diferentes — 404 para um paciente que não existe, 422 para
// uma receita que o domínio recusou — e porque misturar as duas faria uma
// recusa clínica parecer um erro de cadastro.

export class UnknownPatient extends Error {
  constructor(readonly patientId: string) {
    super(`${patientId} is not a patient of this record system`)
    this.name = 'UnknownPatient'
  }
}

export class UnknownPractitioner extends Error {
  constructor(readonly crm: string) {
    super(`no practitioner is registered under ${crm}`)
    this.name = 'UnknownPractitioner'
  }
}

export class MedicationNotInCatalogue extends Error {
  constructor(readonly medicationId: string) {
    super(
      `${medicationId} is not in the clinical catalogue. The prescribing context would be ` +
        'incomplete, and an aggregate fed an incomplete context evaluates no invariant at all.',
    )
    this.name = 'MedicationNotInCatalogue'
  }
}

export class UnknownPrescription extends Error {
  constructor(readonly prescriptionId: string) {
    super(`${prescriptionId} is not a prescription of this record system`)
    this.name = 'UnknownPrescription'
  }
}

/**
 * O desfecho da receita foi pedido e ela não está `pending`.
 *
 * Duas causas possíveis, e elas aparecem na mensagem porque significam coisas
 * diferentes: a receita já tem um desfecho (uma mensagem atrasada chegando
 * depois do fim da saga), ou a correlação não é a dela (um comando de outra
 * saga pedindo um desfecho desta). As duas são recusas de REGRA, não de
 * infraestrutura — tentar de novo dá o mesmo resultado, e por isso a saga não
 * tenta.
 */
export class PrescriptionNotPending extends Error {
  constructor(
    readonly prescriptionId: string,
    readonly status: string,
    readonly ownSagaId: string,
    readonly commandSagaId: string,
  ) {
    super(
      `${prescriptionId} is ${status} and belongs to saga ${ownSagaId}; the command carries ` +
        `${commandSagaId}. Only a pending prescription of the same saga takes an outcome.`,
    )
    this.name = 'PrescriptionNotPending'
  }
}
