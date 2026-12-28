// Onde as migrations vivem, resolvido a partir DESTE arquivo e não do
// diretório de trabalho. O runner é chamado da raiz (`yarn db:migrate`), de
// dentro do container e do vitest, e os três têm `cwd` diferentes.
import { join } from 'node:path'

export const MIGRATIONS_DIRECTORY = join(__dirname, '..', 'migrations')
