// COMO O `.proto` É CARREGADO — num lugar só, para os dois lados.
//
// O servidor da Farmácia e o cliente do Prontuário carregam o MESMO arquivo
// com as MESMAS opções. Isso não é organização: `keepCase`, `longs`, `enums`,
// `defaults` e `oneofs` mudam a FORMA do objeto JavaScript que atravessa o
// fio. Um lado com `keepCase: true` e o outro sem produzem `saga_id` de um
// lado e `sagaId` do outro — os dois compilam, os dois sobem, e o campo chega
// vazio. É a quarta falha deste projeto ("superfície divergindo") na versão
// mais silenciosa dela.
//
// `@grpc/grpc-js` NÃO é importado aqui, de propósito. `packages/contracts` é o
// piso do workspace e carrega só a definição; montar servidor ou cliente a
// partir dela é trabalho de quem tem um processo. É também o que mantém o
// pacote utilizável por um consumidor que só queira inspecionar o contrato —
// que é exatamente o que `pharmacy-proto.spec.ts` faz.
//
// O CAMINHO É RESOLVIDO A PARTIR DESTE ARQUIVO e não do diretório de trabalho:
// o `.proto` é lido em runtime, e o processo roda da raiz do repositório, de
// dentro do container e do vitest — três `cwd` diferentes. Essa lição custou
// caro no plano do gRPC do repositório irmão, e é também por isso que o
// `Dockerfile` de cada serviço copia o diretório de contratos.
import { join } from 'node:path'
import { loadSync, type PackageDefinition } from '@grpc/proto-loader'

export const PHARMACY_PROTO_PATH = join(__dirname, '..', 'proto', 'pharmacy.proto')

/**
 * As opções do carregador, e o que cada uma decide:
 *
 *   `keepCase`  — os campos ficam como estão no `.proto` (`saga_id`). Sem ela
 *                 o carregador os converte para camelCase e o código deixa de
 *                 parecer com o contrato que ele implementa.
 *   `longs`     — `uint32` cabe em `number`, mas um `int64` futuro não. String
 *                 é a representação que não perde precisão em silêncio.
 *   `enums`     — não há enum no contrato hoje; a opção fica fixada para que o
 *                 primeiro não mude a forma do objeto sem ninguém decidir.
 *   `defaults`  — campo ausente chega como zero/vazio em vez de `undefined`,
 *                 que é a semântica do proto3.
 *   `oneofs`    — idem, para quando houver `oneof`.
 */
export const PHARMACY_LOADER_OPTIONS = {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
} as const

export const PHARMACY_SERVICE_NAME = 'hospital.pharmacy.v1.PharmacyCommandService'

export function loadPharmacyPackageDefinition(): PackageDefinition {
  return loadSync(PHARMACY_PROTO_PATH, { ...PHARMACY_LOADER_OPTIONS })
}

/** A forma dos objetos que atravessam o fio, com `keepCase: true`. */
export interface ReserveStockRequestWire {
  readonly saga_id: string
  readonly prescription_id: string
  readonly items: readonly { readonly medication_id: string; readonly quantity: number }[]
}

export interface ReserveStockResponseWire {
  readonly reservation_id: string
  /** `true` quando o comando já tinha sido aplicado. Ver o `.proto`. */
  readonly already_applied: boolean
}

export interface ConfirmDispensationRequestWire {
  readonly saga_id: string
  readonly reservation_id: string
}

export interface ConfirmDispensationResponseWire {
  readonly dispensation_id: string
  readonly already_applied: boolean
}

export interface ReleaseReservationRequestWire {
  readonly saga_id: string
  readonly reservation_id: string
}

export interface ReleaseReservationResponseWire {
  readonly reservation_id: string
  readonly already_applied: boolean
}

export interface CancelDispensationRequestWire {
  readonly saga_id: string
  readonly dispensation_id: string
}

export interface CancelDispensationResponseWire {
  readonly dispensation_id: string
  readonly already_applied: boolean
}

/**
 * CADA RPC desta Farmácia É UM PASSO DA SAGA, e o nome é o mesmo dos dois
 * lados. A lista é literal porque ela é o contrato entre o `.proto` e o
 * injetor de falha do limite de transporte — derivá-la do `PackageDefinition`
 * faria o injetor aceitar qualquer método novo sem ninguém decidir nada.
 */
export const PHARMACY_RPC_NAMES = [
  'ReserveStock',
  'ConfirmDispensation',
  'ReleaseReservation',
  'CancelDispensation',
] as const

export type PharmacyRpcName = (typeof PHARMACY_RPC_NAMES)[number]
