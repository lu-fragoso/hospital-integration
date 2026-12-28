# Fixtures negativas do guarda de versão uniforme

Estes `package.json` **não** são pacotes do workspace e **não** estão no campo
`workspaces` da raiz. Eles existem para que
`scripts/dependency-versions.spec.ts` tenha uma falha **construída**, e não
imaginada.

Um guarda sem falha construída é decoração: num workspace onde nenhuma
dependência está duplicada, o guarda fica verde de graça e ninguém descobre se
ele consegue ficar vermelho. Este projeto já publicou um guarda que continuou
verde depois que o comportamento guardado foi apagado.

- `conflicting/` — dois manifestos declarando `pg` em faixas diferentes. O
  guarda **tem** de reportar o conflito, nomeando as duas faixas e os dois
  arquivos.
- `uniform/` — os mesmos dois manifestos com a mesma faixa. Sem este par, um
  guarda que reportasse conflito para QUALQUER dependência repetida passaria
  no teste acima pelo motivo errado.

O `tsconfig.json` e o `vitest.config.ts` excluem este diretório.
