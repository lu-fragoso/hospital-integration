// Os quatro eventos do núcleo transacional, lidos pelo validador que o
// consumidor da Fase 1 vai usar.
//
// O que está sendo testado não é "o tipo existe" — tipo não existe em runtime.
// É o PARSER, que é a única coisa entre um corpo JSON vindo do broker e o
// domínio. Todo caso negativo aqui corresponde a uma mensagem que um broker
// real pode entregar: campo faltando, tipo errado, `eventType` de outra fila,
// quantidade negativa, instante em formato de outro produtor.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ContractViolation,
  EVENT_TYPES,
  EXCHANGE,
  parseDispensationConfirmed,
  parsePrescriptionCreated,
  parsePrescriptionFulfilled,
  parseStockReserved,
  routingKeyOf,
} from './index.ts'

function envelope(eventType: string, payload: unknown): unknown {
  return {
    eventId: 'EVT-00001',
    eventType,
    correlationId: 'SAGA-00001',
    occurredAt: '2026-01-02T03:04:05.006Z',
    payloadVersion: 1,
    payload,
  }
}

const CREATED_PAYLOAD = {
  prescriptionId: 'PRE-00001',
  patientId: 'PAT-0001',
  prescriberCrm: 'CRM/MG 100001',
  lines: [{ medicationId: 'MED-00001', quantity: 2 }],
}

describe('the event catalogue is the one phase 1 consumes, and nothing more', () => {
  it('declares exactly the four forward steps of the happy path', () => {
    expect([...EVENT_TYPES]).toEqual([
      'prescription.created',
      'stock.reserved',
      'dispensation.confirmed',
      'prescription.fulfilled',
    ])
  })

  it('has no compensation event: those arrive in phase 2 with the code that emits them', () => {
    const speculative = [
      'reservation.released',
      'dispensation.cancelled',
      'prescription.unfulfilled',
    ]
    for (const type of speculative) {
      expect(EVENT_TYPES as readonly string[]).not.toContain(type)
    }
  })

  it('derives the routing key from the event type, with no second map to drift from', () => {
    for (const type of EVENT_TYPES) {
      expect(routingKeyOf(type)).toBe(type)
    }
    expect(EXCHANGE).toBe('hospital.events')
  })
})

describe('a well-formed envelope parses into the typed event', () => {
  it('reads prescription.created with its lines', () => {
    const parsed = parsePrescriptionCreated(envelope('prescription.created', CREATED_PAYLOAD))
    expect(parsed.eventId).toBe('EVT-00001')
    expect(parsed.correlationId).toBe('SAGA-00001')
    expect(parsed.occurredAt).toBe('2026-01-02T03:04:05.006Z')
    expect(parsed.payloadVersion).toBe(1)
    expect(parsed.payload.lines).toEqual([{ medicationId: 'MED-00001', quantity: 2 }])
  })

  it('reads the other three', () => {
    expect(
      parseStockReserved(
        envelope('stock.reserved', {
          reservationId: 'RSV-00001',
          prescriptionId: 'PRE-00001',
          lines: [{ medicationId: 'MED-00001', quantity: 2 }],
        }),
      ).payload.reservationId,
    ).toBe('RSV-00001')

    expect(
      parseDispensationConfirmed(
        envelope('dispensation.confirmed', {
          dispensationId: 'DSP-00001',
          reservationId: 'RSV-00001',
          prescriptionId: 'PRE-00001',
        }),
      ).payload.dispensationId,
    ).toBe('DSP-00001')

    expect(
      parsePrescriptionFulfilled(
        envelope('prescription.fulfilled', {
          prescriptionId: 'PRE-00001',
          dispensationId: 'DSP-00001',
        }),
      ).payload.prescriptionId,
    ).toBe('PRE-00001')
  })
})

describe('what the parser refuses, and each case is a message a broker can deliver', () => {
  it('refuses an event of another type, naming both', () => {
    expect(() => parsePrescriptionCreated(envelope('stock.reserved', CREATED_PAYLOAD))).toThrow(
      ContractViolation,
    )
    expect(() => parsePrescriptionCreated(envelope('stock.reserved', CREATED_PAYLOAD))).toThrow(
      /must be "prescription.created"/,
    )
  })

  it('refuses a missing field by name', () => {
    const { prescriptionId: _removed, ...withoutId } = CREATED_PAYLOAD
    expect(() => parsePrescriptionCreated(envelope('prescription.created', withoutId))).toThrow(
      /payload.prescriptionId must be a string/,
    )
  })

  it('refuses an empty or blank identifier', () => {
    expect(() =>
      parsePrescriptionCreated(envelope('prescription.created', { ...CREATED_PAYLOAD, patientId: '   ' })),
    ).toThrow(/payload.patientId must not be blank/)
  })

  it('refuses a quantity that is negative, fractional or zero', () => {
    for (const quantity of [-1, 0.5, 0]) {
      expect(() =>
        parsePrescriptionCreated(
          envelope('prescription.created', {
            ...CREATED_PAYLOAD,
            lines: [{ medicationId: 'MED-00001', quantity }],
          }),
        ),
      ).toThrow(ContractViolation)
    }
  })

  it('refuses an empty line list: a prescription with no medication is not a prescription', () => {
    expect(() =>
      parsePrescriptionCreated(envelope('prescription.created', { ...CREATED_PAYLOAD, lines: [] })),
    ).toThrow(/must not be empty/)
  })

  it('refuses a timestamp in any shape other than ISO-8601 UTC with milliseconds', () => {
    const rejected = [
      '2026-01-02T03:04:05Z',
      '2026-01-02T03:04:05.006-03:00',
      '2026-01-02 03:04:05.006Z',
      'not a date',
    ]
    for (const occurredAt of rejected) {
      expect(() =>
        parsePrescriptionCreated({
          ...(envelope('prescription.created', CREATED_PAYLOAD) as object),
          occurredAt,
        }),
      ).toThrow(/ISO-8601 UTC timestamp/)
    }
  })

  it('refuses payloadVersion zero: versions start at 1', () => {
    expect(() =>
      parsePrescriptionCreated({
        ...(envelope('prescription.created', CREATED_PAYLOAD) as object),
        payloadVersion: 0,
      }),
    ).toThrow(/starts at 1/)
  })
})

describe('the contract package reads no clock', () => {
  // O determinismo é regra global do plano, e a forma mais provável de
  // quebrá-lo aqui é alguém preencher `occurredAt` por conveniência dentro do
  // próprio contrato — momento em que nenhum teste de saga consegue mais pinar
  // uma ordem. A varredura é textual de propósito: ela pega a linha ANTES de
  // ela ter consequência observável.
  /**
   * O código sem os comentários.
   *
   * A varredura pergunta o que o módulo EXECUTA, e comentário não executa.
   * Sem isto, o comentário que EXPLICA a regra — "`occurredAt` é fornecido
   * pelo chamador, nunca um `new Date()` aqui" — faria a varredura falhar, e a
   * correção óbvia seria apagar a explicação. Guardas que punem a prosa certa
   * são desligados em duas semanas.
   *
   * A remoção é ingênua de propósito — comentário de bloco e comentário de
   * linha, sem entender string — e por isso o bloco abaixo tem um controle que
   * confere que ela não comeu o código junto.
   */
  function withoutComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  }

  const sources = ['src/envelope.ts', 'src/events.ts'].map((file) => ({
    file,
    code: withoutComments(readFileSync(join(__dirname, file), 'utf8')),
  }))

  it('reads the two source files it claims to scan, and the stripped code is still code', () => {
    // Dois pinos num teste só, e os dois são necessários: uma varredura sobre
    // zero arquivos passa verde, e uma varredura sobre texto vazio também.
    expect(sources).toHaveLength(2)
    for (const source of sources) {
      expect(source.code.length, source.file).toBeGreaterThan(500)
      expect(source.code, source.file).toContain('export')
    }
  })

  it('contains no Date.now, no new Date() without an argument and no Math.random', () => {
    for (const source of sources) {
      expect(source.code, source.file).not.toMatch(/Date\.now\s*\(/)
      expect(source.code, source.file).not.toMatch(/new Date\s*\(\s*\)/)
      expect(source.code, source.file).not.toMatch(/Math\.random\s*\(/)
    }
  })

  it('CONTROL: the scan goes red on a line that does read the clock', () => {
    // A falha construída. Sem ela, os três `not.toMatch` acima passariam
    // igualmente num arquivo vazio, num regex quebrado e num código correto.
    const offending = withoutComments('// occurredAt vem do Clock\nconst t = new Date()\n')
    expect(offending).not.toContain('occurredAt vem do Clock')
    expect(offending).toMatch(/new Date\s*\(\s*\)/)
  })
})
