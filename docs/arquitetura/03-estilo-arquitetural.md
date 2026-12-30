# Passo 3 — Estilo arquitetural

> **FECHADO NA FASE 2.** Este passo foi reaberto quando as duas variantes de
> SAGA passaram a existir como código, e fecha agora que a comparação entre
> elas está MEDIDA. O resultado está em `benchmark/saga-debuggability/` e a
> decisão, com a hipótese que caiu e as cinco limitações, está em
> [`docs/adr-002-orquestracao-ou-coreografia.md`](../adr-002-orquestracao-ou-coreografia.md).

**Situação: pronto.** O estilo, o porquê, e — desde a Fase 2 — qual das duas
formas de coordenação sai melhor na métrica que importa, com o número ao lado
da afirmação.

---

## O estilo: microsserviços, e o que isso custa

Três serviços de domínio (`ehr`, `pharmacy`, `laboratory`) e um gateway, cada
serviço com **dado próprio** e fronteira imposta pelo banco.

**O que compra:** autonomia de deploy, contexto limitado com vocabulário
próprio, e a possibilidade de um quarto sistema entrar sem tocar nos três.

**O que custa, e esta é a metade que raramente aparece escrita:**

| Custo | Onde ele aparece neste repositório |
|---|---|
| A consulta que cruzava serviços deixa de existir | `yarn evidence:denied-join` — o Postgres recusa com `42501`. Na Fase 1 vira artefato versionado |
| Não há transação entre serviços | A SAGA, Fase 2, com os caminhos de compensação exercitados por teste que força a falha |
| Leitura rasgada entre dois serviços | Demonstrada por interleaving determinístico na Fase 1 |
| Amplificação de falha: a leitura composta precisa de N serviços de pé | Medido derrubando um serviço, Fase 1 |
| Consistência eventual visível ao usuário | Provada na Fase 4 por um teste que assere que o modelo de leitura está **atrasado** logo após a escrita |

A decisão de microsserviços só é defensável porque o domínio tem contextos
limitados naturais com donos organizacionais distintos. Num domínio sem isso, a
mesma decisão compra os custos e não compra nada.

---

## A coordenação da transação distribuída: SAGA, nas duas formas

A §7.2 do spec pede as duas, e há uma eficiência deliberada nisso: **coreografia
é o padrão Broker e orquestração é o padrão Mediator**, do Capítulo 6 do livro.
Uma implementação demonstra dois conteúdos da ementa.

```
S1 CreatePrescription        (ehr)       -> prescription: pending
S2 ReserveStock              (pharmacy)  -> reservation: held, estoque decrementado
S3 ConfirmDispensation       (pharmacy)  -> dispensation: confirmed
S4 MarkPrescriptionFulfilled (ehr)       -> prescription: fulfilled

C3 CancelDispensation          (pharmacy) -> dispensation: cancelled
C2 ReleaseReservation          (pharmacy) -> estoque restaurado ao valor anterior
C1 MarkPrescriptionUnfulfilled (ehr)      -> prescription: unfulfilled + prescritor notificado
```

**A diferença entre as duas variantes é só quem decide a ordem.** Os quatro
passos e as três compensações são as mesmas unidades nomeadas, reusadas pelas
duas — e é isso que torna a comparação uma comparação, em vez de dois sistemas
diferentes com o mesmo rótulo.

**O broker é real, e não é preferência.** Coreografia sobre um `EventEmitter` em
processo não é o padrão Broker: é chamada de função, e a pergunta "quem precisa
conhecer quem" perde o sentido porque, em processo, todo mundo conhece todo
mundo. RabbitMQ e não outro porque o caso "a compensação em si falha" precisa de
um destino, e **dead-letter exchange** é o destino honesto.

**A comparação, medida.** Reconstruir uma saga falha custa `1` <!-- hi:results[saga-debuggability].variants.orchestration.stepsToTrace -->
artefato na orquestração e `2` <!-- hi:results[saga-debuggability].variants.choreography.stepsToTrace -->
na coreografia; inserir um quinto passo no meio da saga mexe em
`2` <!-- hi:results[saga-debuggability].variants.orchestration.servicesChangedToAddStep --> serviços
contra `3` <!-- hi:results[saga-debuggability].variants.choreography.servicesChangedToAddStep -->, e o
terceiro é a Farmácia, que não tem nada a ver com o passo novo. **A decisão é
pela orquestração**, e ela está no ADR-002 com todos os números ancorados.

**O que a medição NÃO separou, e está publicado assim mesmo:** a contagem de
arestas de "quem conhece quem" difere por uma só, e uma aresta não sustenta
conclusão nenhuma. O que separa as duas é onde a fiação mora — um componente
contra dois —, e nenhum dos dois a tem completa. A coreografia ganha a linha
que o plano previa: com a Farmácia fora do ar, a receita coreografada é aceita
e espera; a orquestrada é respondida, e a resposta é que ela compensou.

**A coreografia continua construída e exercitada**, pelos mesmos dez cenários
da matriz. Ela é metade da comparação que a §2.2 pede, e apagá-la depois de
medir seria apagar a evidência de que a medição foi feita.

---

## A forma interna de cada serviço, e por que ela é assimétrica

| Serviço | Forma interna | Por quê |
|---|---|---|
| `ehr` (prescrição) | **DDD** — agregado, objetos de valor, serviço de domínio | Regras densas e invariantes na fronteira do agregado: posologia, interação medicamentosa, alergia, medicamento controlado, duração, renovação |
| `pharmacy` | Camadas finas | Estoque e reserva são regras rasas; agregado rico aqui seria cerimônia |
| `laboratory` | Camadas finas | Idem |
| `gateway` | Sem domínio | Autenticação, autorização, roteamento, circuit breaker |

A assimetria **é** a conclusão esperada do experimento do `clean-vs-ddd`
aplicada: a abordagem compensa onde a regra é densa, e cobra cerimônia onde ela
não é. O agregado `Prescription` deste repositório é literalmente o daquele —
portado, com cabeçalho de origem por arquivo e verificação de deriva contra o
SHA pinado.

---

## A espinha narrativa, que é uma decisão de estilo e não de redação

1. **Database per Service** dá autonomia.
2. ...e **cria** o problema: a consulta que cruza serviços deixa de ser um
   `JOIN`.
3. **CQRS** resolve, com um modelo de leitura alimentado por eventos.

A ordem **no git** é parte da demonstração: o artefato do problema é commitado
fases antes do artefato da solução, e `git log` prova a ordem. E o artefato do
problema **continua executável depois**: o fan-out não é apagado quando o modelo
de leitura chegar, porque um leitor que chegue ao fim ainda precisa conseguir
rodar o problema.
