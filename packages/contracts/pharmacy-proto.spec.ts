// O `.proto` é contrato de fio, e este teste o lê como um consumidor leria.
//
// POR QUE ISTO NÃO É CERIMÔNIA. Um `.proto` que não carrega — chave faltando,
// `package` errado, tipo que não resolve — só falha quando o servidor sobe, e
// na Fase 0 não existe servidor. Sem este teste o arquivo ficaria quatro fases
// sem que ninguém soubesse se ele é válido.
//
// E a numeração de campo é pinada por um motivo mais duro: número de campo É o
// contrato em proto3. Renomear um campo é compatível; RENUMERAR é o que quebra
// todo consumidor já implantado, em silêncio, devolvendo lixo em vez de erro.
// Um pino literal aqui transforma esse acidente em build vermelho.
//
// O ÚLTIMO BLOCO ASSERE UMA AUSÊNCIA, e é deliberado: o escopo prometido para
// a Fase 0 é "só o que a Fase 1 consome". Acrescentar `ReleaseReservation`
// agora — contrato de um passo de compensação que não existe — fica vermelho
// até alguém mudar a lista pinada, que é onde a decisão deve ser tomada.
import { describe, expect, it } from 'vitest'
import {
  loadPharmacyPackageDefinition,
  PHARMACY_SERVICE_NAME,
} from './src/pharmacy-grpc.ts'

// As opções do carregador NÃO são repetidas aqui. Elas moram em
// `src/pharmacy-grpc.ts` e são as mesmas que o servidor e o cliente usam —
// um teste que carregasse o `.proto` com outras opções estaria conferindo um
// contrato que ninguém executa.
const definition = loadPharmacyPackageDefinition()

interface ProtoField {
  readonly name: string
  readonly number: number
  readonly type: string
  readonly label: string
}

function fieldsOf(message: string): readonly ProtoField[] {
  const entry = definition[message] as { type?: { field?: ProtoField[] } } | undefined
  const fields = entry?.type?.field
  if (fields === undefined) {
    throw new Error(`${message} is not a message in pharmacy.proto`)
  }
  return fields.map((field) => ({
    name: field.name,
    number: field.number,
    type: field.type,
    label: field.label,
  }))
}

describe('pharmacy.proto loads and declares the command surface of phase 1', () => {
  it('declares exactly the two forward steps that cross the EHR/Pharmacy boundary', () => {
    const service = definition[PHARMACY_SERVICE_NAME]
    expect(service).toBeDefined()
    expect(Object.keys(service as object).sort()).toEqual(['ConfirmDispensation', 'ReserveStock'])
  })

  it('names every message under the versioned package', () => {
    // `hospital.pharmacy.v1` e não `hospital.pharmacy`: a versão no pacote é o
    // que permite dois contratos conviverem quando um consumidor ainda não foi
    // reimplantado. Sem ela, "versionar o contrato" vira renomear mensagem.
    expect(Object.keys(definition).sort()).toEqual([
      'hospital.pharmacy.v1.ConfirmDispensationRequest',
      'hospital.pharmacy.v1.ConfirmDispensationResponse',
      'hospital.pharmacy.v1.PharmacyCommandService',
      'hospital.pharmacy.v1.RequestedItem',
      'hospital.pharmacy.v1.ReserveStockRequest',
      'hospital.pharmacy.v1.ReserveStockResponse',
    ])
  })
})

describe('the wire numbers are pinned, because renumbering breaks silently', () => {
  it('pins RequestedItem', () => {
    expect(fieldsOf('hospital.pharmacy.v1.RequestedItem')).toEqual([
      { name: 'medication_id', number: 1, type: 'TYPE_STRING', label: 'LABEL_OPTIONAL' },
      { name: 'quantity', number: 2, type: 'TYPE_UINT32', label: 'LABEL_OPTIONAL' },
    ])
  })

  it('pins ReserveStockRequest, including the repeated item list', () => {
    expect(fieldsOf('hospital.pharmacy.v1.ReserveStockRequest')).toEqual([
      { name: 'saga_id', number: 1, type: 'TYPE_STRING', label: 'LABEL_OPTIONAL' },
      { name: 'prescription_id', number: 2, type: 'TYPE_STRING', label: 'LABEL_OPTIONAL' },
      { name: 'items', number: 3, type: 'TYPE_MESSAGE', label: 'LABEL_REPEATED' },
    ])
  })

  it('pins both responses and the confirmation request', () => {
    expect(fieldsOf('hospital.pharmacy.v1.ReserveStockResponse')).toEqual([
      { name: 'reservation_id', number: 1, type: 'TYPE_STRING', label: 'LABEL_OPTIONAL' },
      // Acrescentado na Fase 1, com os dois consumidores no mesmo commit. O
      // número 2 é NOVO: ele nunca foi usado por outro campo, que é a única
      // forma compatível de acrescentar em proto3.
      { name: 'already_applied', number: 2, type: 'TYPE_BOOL', label: 'LABEL_OPTIONAL' },
    ])
    expect(fieldsOf('hospital.pharmacy.v1.ConfirmDispensationRequest')).toEqual([
      { name: 'saga_id', number: 1, type: 'TYPE_STRING', label: 'LABEL_OPTIONAL' },
      { name: 'reservation_id', number: 2, type: 'TYPE_STRING', label: 'LABEL_OPTIONAL' },
    ])
    expect(fieldsOf('hospital.pharmacy.v1.ConfirmDispensationResponse')).toEqual([
      { name: 'dispensation_id', number: 1, type: 'TYPE_STRING', label: 'LABEL_OPTIONAL' },
      { name: 'already_applied', number: 2, type: 'TYPE_BOOL', label: 'LABEL_OPTIONAL' },
    ])
  })

  it('goes red when a pinned number is read from the wrong field', () => {
    // O controle negativo do pino: se `fieldsOf` devolvesse uma lista vazia por
    // causa de uma mudança na forma do `@grpc/proto-loader`, os três testes
    // acima passariam a comparar `[]` com `[]`... não — eles falhariam. O que
    // este teste cobre é o outro lado: que `fieldsOf` LANÇA para um nome que
    // não existe, em vez de devolver vazio em silêncio.
    expect(() => fieldsOf('hospital.pharmacy.v1.ReleaseReservationRequest')).toThrow(
      /is not a message/,
    )
  })
})

describe('what the contract does NOT declare yet, and the absence is the decision', () => {
  it('has no compensation RPC: those belong to phase 2, with the services that run them', () => {
    const service = definition[PHARMACY_SERVICE_NAME] as Record<
      string,
      unknown
    >
    expect(service['ReleaseReservation']).toBeUndefined()
    expect(service['CancelDispensation']).toBeUndefined()
  })

  it('has no laboratory contract in this repository yet', () => {
    expect(
      Object.keys(definition).filter((name) => name.includes('laboratory')),
    ).toEqual([])
  })
})
