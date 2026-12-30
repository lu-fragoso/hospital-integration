// O CLIENTE HTTP DO REPOSITÓRIO — e ele existe por causa do TLS da Fase 3.
//
// Até aqui todo cliente usava `fetch`, e `fetch` resolveu bem enquanto tudo
// era texto claro. Com TLS entre o gateway e os serviços, a pergunta "em qual
// autoridade certificadora este cliente confia?" passa a ter de ser respondida
// por chamada — a CA é gerada na subida e não está no armazém de confiança do
// sistema. O `fetch` do Node só aceita isso por um `dispatcher` do undici, que
// é um objeto interno do runtime; `node:https` aceita `ca` como opção, que é
// exatamente a pergunta sendo respondida onde ela é feita.
//
// O SEGUNDO MOTIVO é o gateway: ele precisa do CORPO EM BYTES para repassar,
// e do `content-length` que veio, sem reserializar. `fetch` entrega texto já
// decodificado; `node:http` entrega os bytes.
//
// `ca` AUSENTE SIGNIFICA TEXTO CLARO, e a escolha do esquema é feita pela URL,
// não por uma flag: `https://` usa `node:https`, `http://` usa `node:http`.
// Um cliente que decidisse o esquema por conta própria poderia falar texto
// claro com um servidor TLS e produzir um erro de protocolo em vez de um erro
// de confiança.
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

export interface HttpResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly body: Buffer
}

export interface HttpRequestOptions {
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Buffer | string
  /** A autoridade certificadora em que confiar. Ausente: a do sistema. */
  readonly ca?: string
  /** Teto de tempo da chamada. É cão de guarda, não espera: ver o comentário. */
  readonly timeoutMilliseconds?: number
}

/**
 * O TETO DE TEMPO É CÃO DE GUARDA E NÃO MECANISMO.
 *
 * Nenhum teste deste repositório depende dele para ficar verde: o que o
 * circuit breaker conta é FALHA, e falha chega por `ECONNREFUSED` ou por 5xx,
 * não por prazo. Ele existe para que uma chamada a um serviço que aceitou a
 * conexão e nunca respondeu termine com um erro nomeado em vez de pendurar o
 * processo do gateway — que é o modo de falha que um gateway sem prazo tem.
 */
const DEFAULT_TIMEOUT_MILLISECONDS = 15_000

export class HttpCallFailed extends Error {
  constructor(
    readonly url: string,
    cause: unknown,
  ) {
    super(`${url} did not answer: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'HttpCallFailed'
  }
}

export async function httpCall(url: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
  const target = new URL(url)
  const secure = target.protocol === 'https:'
  const send = secure ? httpsRequest : httpRequest
  const payload =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, 'utf8')

  return new Promise<HttpResponse>((resolve, reject) => {
    const outgoing = send(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: options.method ?? 'GET',
        headers: {
          ...options.headers,
          ...(payload === undefined ? {} : { 'content-length': String(payload.byteLength) }),
        },
        ...(secure && options.ca !== undefined ? { ca: options.ca } : {}),
      },
      (incoming) => {
        const chunks: Buffer[] = []
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
        incoming.on('end', () => {
          resolve({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            body: Buffer.concat(chunks),
          })
        })
        incoming.on('error', (error: Error) => reject(new HttpCallFailed(url, error)))
      },
    )
    outgoing.setTimeout(options.timeoutMilliseconds ?? DEFAULT_TIMEOUT_MILLISECONDS, () => {
      outgoing.destroy(new Error('the call exceeded its watchdog'))
    })
    outgoing.on('error', (error: Error) => reject(new HttpCallFailed(url, error)))
    if (payload !== undefined) outgoing.write(payload)
    outgoing.end()
  })
}

export interface JsonOutcome {
  readonly status: number
  readonly body: unknown
  readonly responseBytes: number
}

/** A mesma chamada, com o corpo lido como JSON. `204` e corpo vazio viram `null`. */
export async function jsonCall(
  url: string,
  options: HttpRequestOptions = {},
): Promise<JsonOutcome> {
  const response = await httpCall(url, {
    ...options,
    headers: {
      accept: 'application/json',
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...options.headers,
    },
  })
  const text = response.body.toString('utf8')
  return {
    status: response.status,
    body: text.length === 0 ? null : (JSON.parse(text) as unknown),
    responseBytes: response.body.byteLength,
  }
}
