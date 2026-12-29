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
 * A Farmácia respondeu, e respondeu recusando.
 *
 * NÃO É COMPENSAÇÃO. Nesta fase o caminho para a frente simplesmente para, a
 * prescrição fica `pending`, e nada desfaz nada — é a Fase 2 que transforma
 * esta parada em compensação. O nome diz isso para que nenhum teste de caminho
 * feliz passe por evidência de saga.
 */
export class ForwardPathStopped extends Error {
  constructor(
    readonly prescriptionId: string,
    readonly step: string,
    // `reason` e não `cause`: `Error` já tem um membro `cause`, e uma
    // propriedade de parâmetro com esse nome o sobrescreveria. O TypeScript
    // recusa, e com razão — o `cause` de `Error` é uma CAUSA ENCADEADA, outro
    // erro, e não um texto.
    readonly reason: string,
  ) {
    super(
      `the forward path of ${prescriptionId} stopped at ${step}: ${reason}. Nothing compensates ` +
        'in this phase — the prescription stays pending.',
    )
    this.name = 'ForwardPathStopped'
  }
}
