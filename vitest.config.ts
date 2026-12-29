import { defineConfig } from 'vitest/config'
import swc from 'unplugin-swc'
// fonte única das opções de parser/transform do swc, compartilhada com
// tools/swc-register.cjs — ver aquele arquivo para o porquê.
import jsc from './tools/swc-options.cjs'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['**/*.spec.ts'],
    // Duas exclusões, por dois motivos diferentes.
    //
    // `scripts/fixtures/**`: as fixtures negativas contêm imports que violam a
    // regra de dependência de propósito. Não são testes.
    //
    // `siblings/**`: o CI faz checkout dos repositórios irmãos PARA DENTRO do
    // workspace (o actions/checkout recusa sair dele), e sem esta linha o
    // vitest coletaria as suítes DELES junto com a daqui — centenas de testes
    // verdes que não dizem nada sobre este repositório, e um vermelho que
    // ninguém saberia de quem é.
    exclude: ['**/node_modules/**', 'scripts/fixtures/**', 'siblings/**'],
    // Os testes de persistência abrem conexão com um Postgres de verdade e
    // aplicam migrations antes de asserir. O padrão de 5 s não dá folga num
    // Windows frio, e um timeout curto aqui produziria exatamente a suíte
    // intermitente que o plano proíbe.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // ARQUIVOS EM SÉRIE, E A RAZÃO É ESTRUTURAL.
    //
    // Há UM Postgres e UM RabbitMQ, e a partir da Fase 1 vários specs os
    // ESCREVEM: eles emitem prescrições, reservam estoque, e alguns devolvem o
    // banco ao estado do seed para poder asserir valores literais. Dois
    // arquivos fazendo isso ao mesmo tempo veriam o estado um do outro, e a
    // suíte passaria a falhar de vez em quando — intermitência, que é
    // exatamente o que este repositório não tem.
    //
    // A alternativa seria um banco por arquivo de teste. Ela custa um
    // container por arquivo e, pior, tiraria do caminho de teste a coisa que
    // este repositório está demonstrando: um banco só, com roles que não se
    // alcançam. O custo desta linha é uma suíte mais lenta, e ele é declarado.
    fileParallelism: false,
  },
  plugins: [
    swc.vite({
      module: { type: 'es6' },
      jsc,
    }),
  ],
})
