# Fixture negativa do guarda de prosa — a âncora que mente

Este arquivo **não** é documentação do repositório. Ele existe para que
`scripts/prose-guard.spec.ts` tenha uma falha **construída**, e não imaginada.

Um guarda sem falha construída é decoração, e este projeto já publicou um
guarda que continuou verde depois que o comportamento guardado foi apagado.

O número abaixo está deliberadamente errado: a rastreabilidade diz outro valor.

O payload gRPC ficou em `9999` <!-- hi:decisions[transport.prescription.grpc].value -->
do REST.

E a linha abaixo aponta para um campo que **não existe**, que é o segundo modo
de falha: campo renomeado sem atualizar a prosa.

O GraphQL economizou `3` <!-- hi:decisions[transport.exam-composed-view.graphql].fieldThatNeverExisted -->
idas e voltas.
