// FIXTURE NEGATIVA — ela EXISTE para derrubar `services-do-not-import-each-other`.
//
// Um serviço importando o outro é o atalho que apaga a fronteira: o compilador
// passaria a aceitar uma chamada que, em produção, atravessa rede, processo e
// role de banco. A comunicação entre serviços é gRPC e broker, nunca import.
import { leaf } from '../../pharmacy/src/leaf.ts'

export const reached = leaf
