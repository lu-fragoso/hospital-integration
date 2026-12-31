// A SUPERFÍCIE PÚBLICA DA PLATAFORMA — e cada entrada dela carrega a sua
// política, amarrada à rota e não a um middleware ao lado.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE A POLÍTICA É UM CAMPO DA ROTA.
//
// A §7.5 pede "cobertura de política por construção: um teste enumera todas as
// rotas e todos os handlers registrados e falha se algum não tiver política
// vinculada; rota nova sem política é build vermelho, não achado de code
// review". Isso só é possível se a política for DADO ligado à rota. Num
// middleware que decide por `if` sobre o caminho, não há lista para enumerar:
// uma rota nova simplesmente não casa nenhum `if`, e o `else` decide — e o
// `else` que existe em quase todo gateway é "deixa passar".
//
// Aqui o tipo não deixa: `GatewaySurface` exige `policy`, e `policy` é um
// união fechada de `public` (com o motivo escrito) ou `protected` (com recurso,
// ação e de onde sai a instância). Não há terceira forma, e não há default.
//
// ───────────────────────────────────────────────────────────────────────────
// OS QUATRO TRANSPORTES ESTÃO NA MESMA LISTA.
//
// REST, GraphQL, WebSocket e gRPC. A matriz de conformidade roda contra os
// quatro e a cobertura de política enumera os quatro, porque a quarta falha
// deste projeto — superfície divergindo entre transportes — na sua versão de
// segurança é exatamente "o RBAC cobre o REST e esquece o gRPC".
//
// AS RPCS DO gRPC NÃO SÃO ESCRITAS À MÃO: elas vêm de `PHARMACY_RPC_NAMES`, do
// pacote de contratos. Uma RPC nova no `.proto` aparece aqui sem política e o
// teste de cobertura fica vermelho — que é a diferença entre um guarda e uma
// lista que alguém se lembra de atualizar.
import { PHARMACY_RPC_NAMES, type PharmacyRpcName } from '@hospital/contracts'
import type { Action, Resource, Transport } from '@hospital/security'
import type { UpstreamName } from './upstreams.ts'

/**
 * De onde sai a INSTÂNCIA do recurso — e é esta a diferença entre RBAC na rota
 * e RBAC no recurso.
 *
 * `owner_lookup` é o caso que custa caro e que está declarado: para
 * `GET /exams/:examId` o gateway não sabe de quem é o exame, e NÃO PODE saber
 * pelo banco — ele conecta como `gateway_app`, que não enxerga o schema
 * `laboratory`. Ele pergunta ao serviço dono, por uma rota interna, ANTES de
 * decidir. Uma chamada a mais, que é o preço que a §7.4 cobra da camada de
 * autorização. O gatilho para tirá-la é o modelo de leitura da Fase 4, que o
 * gateway pode ler sem atravessar fronteira de serviço nenhuma.
 */
export type ResourceLocator =
  | { readonly kind: 'patient_in_path'; readonly parameter: string }
  | { readonly kind: 'patient_in_body'; readonly field: string }
  | {
      readonly kind: 'owner_lookup'
      readonly parameter: string
      readonly service: UpstreamName
      /** O caminho da rota de posse, com `:id`. */
      readonly path: string
    }
  /** O paciente sai das variáveis da consulta GraphQL. Ver `graphql-front.ts`. */
  | { readonly kind: 'graphql' }
  /** O paciente sai da mensagem `subscribe`. Ver `websocket-front.ts`. */
  | { readonly kind: 'websocket_subscribe' }
  /** Comando sem dono: a relação é `none` e o papel decide sozinho. */
  | { readonly kind: 'unowned' }

export type RoutePolicy =
  | { readonly kind: 'public'; readonly why: string }
  | {
      readonly kind: 'protected'
      readonly resource: Resource
      readonly action: Action
      readonly locate: ResourceLocator
    }

export interface GatewaySurface {
  readonly transport: Transport
  /** Como a operação é nomeada na cobertura e no relatório. Única entre todas. */
  readonly operation: string
  readonly policy: RoutePolicy
}

export interface RestRoute extends GatewaySurface {
  readonly method: string
  /** O caminho COMO O GATEWAY O EXPÕE. Segmentos com `:` são parâmetros. */
  readonly path: string
  readonly upstream: UpstreamName
  /** O caminho no serviço de baixo. Separado porque os dois podem divergir. */
  readonly upstreamPath: string
  /** O que o serviço responde no caminho feliz. Relaiado como veio. */
  readonly successStatus: number
}

/**
 * AS ROTAS REST.
 *
 * O QUE NÃO ESTÁ AQUI, e a ausência é decisão declarada: as rotas internas dos
 * serviços — `/internal/messaging/pump`, `/internal/fault-plan`,
 * `/internal/ownership/...` — NÃO são expostas. Elas são operação e injeção de
 * falha, e pô-las atrás de uma política seria dar a elas um nome público que
 * elas não devem ter. Os serviços não publicam porta ao host no perfil padrão,
 * então elas não são alcançáveis de fora; de dentro da rede, são.
 */
export const REST_ROUTES: readonly RestRoute[] = [
  {
    transport: 'rest',
    operation: 'GET /health',
    method: 'GET',
    path: '/health',
    upstream: 'ehr',
    upstreamPath: '/health',
    successStatus: 200,
    policy: {
      kind: 'public',
      why:
        'a saúde do gateway é lida por orquestrador de container, que não tem token. Ela não ' +
        'revela dado nenhum: responde o nome do processo e "up".',
    },
  },
  {
    transport: 'rest',
    operation: 'GET /patients/:patientId',
    method: 'GET',
    path: '/patients/:patientId',
    upstream: 'ehr',
    upstreamPath: '/patients/:patientId',
    successStatus: 200,
    policy: {
      kind: 'protected',
      resource: 'patient_record',
      action: 'read',
      locate: { kind: 'patient_in_path', parameter: 'patientId' },
    },
  },
  {
    transport: 'rest',
    operation: 'GET /patients/:patientId/prescriptions',
    method: 'GET',
    path: '/patients/:patientId/prescriptions',
    upstream: 'ehr',
    upstreamPath: '/patients/:patientId/prescriptions',
    successStatus: 200,
    policy: {
      kind: 'protected',
      resource: 'prescription',
      action: 'read',
      locate: { kind: 'patient_in_path', parameter: 'patientId' },
    },
  },
  {
    // A ROTA QUE A MATRIZ DE CONFORMIDADE COMPARA. Ela, `Query.exams` no
    // GraphQL e o `subscribe` do WebSocket perguntam a MESMA coisa sobre o
    // MESMO recurso, com a mesma leitura por trás (`LaboratoryRepository`).
    transport: 'rest',
    operation: 'GET /patients/:patientId/exams',
    method: 'GET',
    path: '/patients/:patientId/exams',
    upstream: 'laboratory',
    upstreamPath: '/patients/:patientId/exams',
    successStatus: 200,
    policy: {
      kind: 'protected',
      resource: 'exam',
      action: 'read',
      locate: { kind: 'patient_in_path', parameter: 'patientId' },
    },
  },
  {
    transport: 'rest',
    operation: 'GET /exams/:examId',
    method: 'GET',
    path: '/exams/:examId',
    upstream: 'laboratory',
    upstreamPath: '/exams/:examId',
    successStatus: 200,
    policy: {
      kind: 'protected',
      resource: 'exam',
      action: 'read',
      locate: {
        kind: 'owner_lookup',
        parameter: 'examId',
        service: 'laboratory',
        path: '/internal/ownership/exams/:id',
      },
    },
  },
  {
    transport: 'rest',
    operation: 'GET /prescriptions/:prescriptionId',
    method: 'GET',
    path: '/prescriptions/:prescriptionId',
    upstream: 'ehr',
    upstreamPath: '/prescriptions/:prescriptionId',
    successStatus: 200,
    policy: {
      kind: 'protected',
      resource: 'prescription',
      action: 'read',
      locate: {
        kind: 'owner_lookup',
        parameter: 'prescriptionId',
        service: 'ehr',
        path: '/internal/ownership/prescriptions/:id',
      },
    },
  },
  {
    transport: 'rest',
    operation: 'POST /prescriptions',
    method: 'POST',
    path: '/prescriptions',
    upstream: 'ehr',
    upstreamPath: '/prescriptions',
    successStatus: 201,
    policy: {
      kind: 'protected',
      resource: 'prescription',
      action: 'write',
      locate: { kind: 'patient_in_body', field: 'patientId' },
    },
  },
  {
    transport: 'rest',
    operation: 'POST /exams',
    method: 'POST',
    path: '/exams',
    upstream: 'laboratory',
    upstreamPath: '/exams',
    successStatus: 201,
    policy: {
      kind: 'protected',
      resource: 'exam',
      action: 'write',
      locate: { kind: 'patient_in_body', field: 'patientId' },
    },
  },
  {
    transport: 'rest',
    operation: 'POST /exams/:examId/report',
    method: 'POST',
    path: '/exams/:examId/report',
    upstream: 'laboratory',
    upstreamPath: '/exams/:examId/report',
    successStatus: 201,
    policy: {
      kind: 'protected',
      resource: 'exam',
      action: 'write',
      locate: {
        kind: 'owner_lookup',
        parameter: 'examId',
        service: 'laboratory',
        path: '/internal/ownership/exams/:id',
      },
    },
  },
  {
    // O HISTÓRICO COMPOSTO, PELO MODELO DE LEITURA — a rota que fecha a
    // narrativa da §7.3 na superfície pública.
    //
    // A política é `patient_in_path` e não `owner_lookup`, e a diferença é a
    // decisão: o paciente ESTÁ no caminho, então o gateway decide sem
    // perguntar a ninguém. Comparar com `GET /exams/:examId`, que paga uma
    // chamada de posse porque o identificador é do exame e o dono não está na
    // URL.
    //
    // E ELA NÃO LÊ O MODELO DE LEITURA PARA AUTORIZAR. A autorização acontece
    // ANTES, sobre o identificador do caminho; o modelo de leitura é
    // consultado depois, pelo serviço, e o gateway nunca enxerga o schema.
    transport: 'rest',
    operation: 'GET /patients/:patientId/history',
    method: 'GET',
    path: '/patients/:patientId/history',
    upstream: 'readmodel',
    upstreamPath: '/patients/:patientId/history',
    successStatus: 200,
    policy: {
      kind: 'protected',
      resource: 'patient_history',
      action: 'read',
      locate: { kind: 'patient_in_path', parameter: 'patientId' },
    },
  },
  {
    // O MEDIADOR, ATRÁS DO GATEWAY. É esta rota que faz "quatro processos
    // atrás do gateway" ser literal e não uma contagem de containers.
    transport: 'rest',
    operation: 'POST /sagas/prescriptions',
    method: 'POST',
    path: '/sagas/prescriptions',
    upstream: 'orchestrator',
    upstreamPath: '/sagas/prescriptions',
    successStatus: 201,
    policy: {
      kind: 'protected',
      resource: 'prescription',
      action: 'write',
      locate: { kind: 'patient_in_body', field: 'patientId' },
    },
  },
]

/** O caminho do GraphQL, igual ao do Laboratório, para a URL ser reconhecível. */
export const GATEWAY_GRAPHQL_PATH = '/graphql'

export const GRAPHQL_SURFACE: GatewaySurface = {
  transport: 'graphql',
  operation: `POST ${GATEWAY_GRAPHQL_PATH}`,
  policy: {
    kind: 'protected',
    resource: 'exam',
    action: 'read',
    locate: { kind: 'graphql' },
  },
}

/** Onde o `upgrade` acontece. */
export const GATEWAY_WEBSOCKET_PATH = '/notifications'

export const WEBSOCKET_SURFACE: GatewaySurface = {
  transport: 'websocket',
  operation: 'subscribe',
  policy: {
    kind: 'protected',
    resource: 'exam',
    action: 'read',
    locate: { kind: 'websocket_subscribe' },
  },
}

/**
 * AS QUATRO RPCS, derivadas do contrato.
 *
 * Todas são `write`: reservar, confirmar, liberar e cancelar MUDAM estoque. Não
 * há RPC de leitura na Farmácia, e inventar uma distinção aqui faria a matriz
 * ter uma casa que o `.proto` não tem.
 */
export const GRPC_SURFACES: readonly GatewaySurface[] = PHARMACY_RPC_NAMES.map(
  (rpc: PharmacyRpcName): GatewaySurface => ({
    transport: 'grpc',
    operation: rpc,
    policy: {
      kind: 'protected',
      resource: 'pharmacy_command',
      action: 'write',
      locate: { kind: 'unowned' },
    },
  }),
)

/**
 * TODA a superfície, num lugar só — é esta lista que o teste de cobertura
 * enumera, e é a MESMA que o servidor usa para montar os quatro frontes.
 *
 * Que seja a mesma é a coisa inteira: uma lista escrita para o teste seria uma
 * segunda descrição da superfície, e "todas as rotas têm política" passaria a
 * significar "todas as rotas que eu lembrei de listar têm política" — que é
 * exatamente a armadilha de enumerar a lista errada.
 */
export function gatewaySurfaces(): readonly GatewaySurface[] {
  return [...REST_ROUTES, GRAPHQL_SURFACE, WEBSOCKET_SURFACE, ...GRPC_SURFACES]
}
