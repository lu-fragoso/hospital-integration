// O CLIENTE GRAPHQL DESTE REPOSITÓRIO — e ele existe por causa de uma
// armadilha concreta.
//
// ───────────────────────────────────────────────────────────────────────────
// UMA CONSULTA QUE FALHA VOLTA COM HTTP **200**.
//
// GraphQL não usa o código de status para dizer que deu errado. Um resolver
// que lança, um identificador que não existe, um campo nulo onde o esquema diz
// `!` — tudo isso volta `200 OK` com `errors` no corpo, e `data` nulo ou pela
// metade. O repositório irmão encontrou isso medindo: um cenário apontado para
// um registro inexistente respondeu 200, e a medição publicou um número tirado
// de um caminho de erro como se fosse o caminho bom.
//
// A ÚNICA defesa que funciona é o cliente recusar. `graphqlQuery` olha TRÊS
// coisas, e as três são necessárias:
//
//   1. o status — um 400 do Apollo (consulta malformada) continua sendo erro;
//   2. `errors` não vazio — é o caso que o status esconde;
//   3. `data` ausente — uma resposta sem `data` e sem `errors` seria um corpo
//      que não é resposta de GraphQL nenhuma.
//
// `graphqlPost` é o cru, sem recusa: ele existe para os testes que PRECISAM
// ver o 200 com erro dentro, e é com ele que a falha construída é escrita.
import { Buffer } from 'node:buffer'
import { WebSocket } from 'ws'
import { httpCall } from '@hospital/messaging'
import {
  parseServerMessage,
  LABORATORY_GRAPHQL_PATH,
  SUBSCRIBE,
  type LaboratoryServerMessage,
} from '@hospital/contracts'

export interface GraphQLBody {
  readonly data?: unknown
  readonly errors?: readonly { readonly message: string }[]
}

export interface GraphQLOutcome {
  readonly status: number
  readonly text: string
  readonly responseBytes: number
  readonly body: GraphQLBody
}

export class GraphQLRefused extends Error {
  constructor(
    readonly status: number,
    readonly messages: readonly string[],
  ) {
    super(
      `the GraphQL endpoint answered ${status} with ${messages.length} error(s): ` +
        `${messages.join('; ')}. HTTP 200 is not success in GraphQL, and this client refuses ` +
        'to hand back a body that carries errors.',
    )
    this.name = 'GraphQLRefused'
  }
}

/**
 * O que um cliente deste repositório precisa saber para falar com um endpoint
 * que pode estar em TLS.
 *
 * `ca` É A CA INTERNA, gerada na subida. Sem ela, um cliente que falasse com a
 * 4032 em TLS receberia `UNABLE_TO_VERIFY_LEAF_SIGNATURE` — o armazém de
 * confiança do sistema não conhece esta raiz, e não deve conhecer.
 * `authorization` existe para o caminho que passa pelo GATEWAY, em que a mesma
 * consulta viaja com token.
 */
export interface GraphQLClientOptions {
  readonly ca?: string
  readonly authorization?: string
}

/** A requisição crua. Devolve o que veio, inclusive um 200 com `errors`. */
export async function graphqlPost(
  baseUrl: string,
  query: string,
  variables: Readonly<Record<string, unknown>> = {},
  options: GraphQLClientOptions = {},
): Promise<GraphQLOutcome> {
  const response = await httpCall(`${baseUrl}${LABORATORY_GRAPHQL_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.authorization === undefined
        ? {}
        : { authorization: options.authorization }),
    },
    body: JSON.stringify({ query, variables }),
    ...(options.ca === undefined ? {} : { ca: options.ca }),
  })
  const text = response.body.toString('utf8')
  let body: GraphQLBody
  try {
    body = JSON.parse(text) as GraphQLBody
  } catch {
    throw new Error(`the GraphQL endpoint answered ${response.status} with non-JSON: ${text}`)
  }
  return {
    status: response.status,
    text,
    responseBytes: Buffer.byteLength(text, 'utf8'),
    body,
  }
}

/** A requisição que RECUSA. Ver o comentário do topo para as três checagens. */
export async function graphqlQuery<T>(
  baseUrl: string,
  query: string,
  variables: Readonly<Record<string, unknown>> = {},
  options: GraphQLClientOptions = {},
): Promise<T> {
  const outcome = await graphqlPost(baseUrl, query, variables, options)
  const errors = outcome.body.errors ?? []
  if (outcome.status !== 200 || errors.length > 0) {
    throw new GraphQLRefused(
      outcome.status,
      errors.map((error) => error.message),
    )
  }
  if (outcome.body.data === undefined || outcome.body.data === null) {
    throw new Error(
      `the GraphQL endpoint answered ${outcome.status} with no "data" and no "errors": ${outcome.text}`,
    )
  }
  return outcome.body.data as T
}

// ───────────────────────────────────────────────────────────────────────────
// O CLIENTE DA 4033 — e ele existe para que ninguém espere com `sleep`.
//
// A ARMADILHA É CONCRETA: um teste de WebSocket que faça "assine, emita o
// laudo, durma 200 ms, confira" passa na máquina de quem escreveu e falha num
// CI frio. A correção óbvia é dormir mais, e a partir daí a suíte está lenta e
// intermitente ao mesmo tempo. Este repositório não tem teste intermitente.
//
// A DEFESA TEM DUAS METADES, e a segunda é a que quase ninguém escreve:
//
//   1. espera-se por EVENTO, nunca por tempo — `next()` resolve quando a
//      mensagem chega;
//   2. **as mensagens são enfileiradas desde a conexão.** Sem isso haveria
//      corrida na direção oposta: a notificação chega ANTES de alguém chamar
//      `next()`, o ouvinte é instalado depois e a mensagem já passou. A fila
//      torna a ordem das chamadas irrelevante, que é o que "sem corrida"
//      significa.
//
// O PRAZO É UM CÃO DE GUARDA, NÃO UMA ESPERA. Ele nunca produz sucesso: ou a
// mensagem chega e a promessa resolve na hora, ou o prazo estoura e o erro diz
// o que não chegou. Sem ele, uma notificação que nunca sai deixa o processo
// pendurado até o CI matá-lo, e o relatório não diz o que falhou.
export class NotificationNeverArrived extends Error {
  constructor(
    readonly waitedMilliseconds: number,
    readonly seen: readonly string[],
  ) {
    super(
      `no matching message arrived within ${waitedMilliseconds}ms. The socket saw ` +
        `[${seen.join(', ')}]. This is a watchdog, not a wait: the expected message resolves ` +
        'immediately when it arrives.',
    )
    this.name = 'NotificationNeverArrived'
  }
}

/**
 * A ASSINATURA FOI RECUSADA — e este erro existe por causa do gateway.
 *
 * Antes da Fase 3b o socket do Laboratório só recusava mensagem malformada, e
 * o cliente podia esperar pela confirmação sem mais. Com o gateway na frente,
 * uma assinatura pode ser NEGADA POR POLÍTICA: o servidor responde
 * `{"type":"error"}` e fecha. Um cliente que continuasse esperando por
 * `subscribed` ficaria pendurado até o cão de guarda — e um teste de negação
 * passaria a custar o prazo inteiro, o que é a forma mais cara de uma suíte
 * ficar lenta sem ficar melhor.
 *
 * A recusa chega AO MESMO TEMPO em que o servidor a escreve, por evento.
 */
export class SubscriptionRefused extends Error {
  constructor(readonly reason: string) {
    super(`the subscription was refused: ${reason}`)
    this.name = 'SubscriptionRefused'
  }
}

export interface SubscribedSocket {
  readonly socket: WebSocket
  /** A primeira mensagem — já recebida ou futura — que casar com o predicado. */
  next(
    matches: (message: LaboratoryServerMessage) => boolean,
    waitMilliseconds?: number,
  ): Promise<LaboratoryServerMessage>
  close(): Promise<void>
}

const DEFAULT_WATCHDOG_MILLISECONDS = 15_000

/**
 * `ca` e `authorization` pelo mesmo motivo do cliente GraphQL: a 4033 pode
 * estar em TLS, e o mesmo `subscribe` atravessa o gateway com token.
 */
export interface SubscribeOptions {
  readonly waitMilliseconds?: number
  readonly ca?: string
  readonly authorization?: string
}

export async function subscribeToPatient(
  url: string,
  patientId: string,
  options: SubscribeOptions = {},
): Promise<SubscribedSocket> {
  const waitMilliseconds = options.waitMilliseconds ?? DEFAULT_WATCHDOG_MILLISECONDS
  const socket = new WebSocket(url, {
    ...(options.ca === undefined ? {} : { ca: options.ca }),
    ...(options.authorization === undefined
      ? {}
      : { headers: { authorization: options.authorization } }),
  })
  const received: LaboratoryServerMessage[] = []
  const waiting: {
    matches: (message: LaboratoryServerMessage) => boolean
    resolve: (message: LaboratoryServerMessage) => void
  }[] = []

  socket.on('message', (raw: Buffer) => {
    const message = parseServerMessage(JSON.parse(raw.toString()) as unknown)
    const index = waiting.findIndex((entry) => entry.matches(message))
    if (index === -1) {
      received.push(message)
      return
    }
    const [entry] = waiting.splice(index, 1)
    entry?.resolve(message)
  })

  const subscribed: SubscribedSocket = {
    socket,
    next: (matches, wait = waitMilliseconds) =>
      new Promise<LaboratoryServerMessage>((resolve, reject) => {
        const index = received.findIndex((message) => matches(message))
        if (index !== -1) {
          const [message] = received.splice(index, 1)
          if (message !== undefined) {
            resolve(message)
            return
          }
        }
        const watchdog = setTimeout(() => {
          reject(new NotificationNeverArrived(wait, received.map((message) => message.type)))
        }, wait)
        waiting.push({
          matches,
          resolve: (message) => {
            clearTimeout(watchdog)
            resolve(message)
          },
        })
      }),
    close: () =>
      new Promise<void>((resolve) => {
        socket.once('close', () => resolve())
        socket.close()
      }),
  }

  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', (error: Error) => reject(error))
  })
  socket.send(JSON.stringify({ type: SUBSCRIBE, patientId }))
  // ESPERA PELAS DUAS RESPOSTAS POSSÍVEIS, não só pela boa. Ver
  // `SubscriptionRefused`: com o gateway na frente, "negado" é uma resposta
  // legítima do protocolo, e esperar só pela confirmação transformaria toda
  // negação num prazo estourado.
  const answer = await subscribed.next(
    (message) => message.type === 'subscribed' || message.type === 'error',
  )
  if (answer.type === 'error') {
    await subscribed.close()
    throw new SubscriptionRefused(answer.message)
  }
  return subscribed
}
