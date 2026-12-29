// FIXTURE NEGATIVA — ela EXISTE para derrubar `messaging-does-not-know-the-domain`.
//
// O outbox e o inbox transportam ENVELOPE, não agregado. Se a mensageria
// conhecesse o domínio, o formato de fio passaria a ser derivado do modelo, e
// mudar uma classe de domínio quebraria consumidores já implantados.
import { leaf } from '../../domain/src/leaf.ts'

export const reached = leaf
