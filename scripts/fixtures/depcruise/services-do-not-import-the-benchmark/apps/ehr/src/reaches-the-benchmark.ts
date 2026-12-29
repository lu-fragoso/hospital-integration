// FIXTURE NEGATIVA — ela EXISTE para derrubar `services-do-not-import-the-benchmark`.
//
// O benchmark REINICIA O BANCO: ele apaga prescrições, rebobina sequências e
// esvazia filas. Um serviço que o importasse levaria esse botão para dentro do
// processo que atende requisição.
import { leaf } from '../../../benchmark/patient-history/leaf.ts'

export const reached = leaf
