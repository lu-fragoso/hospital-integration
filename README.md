# Hospital Integration Platform

> Integração entre sistemas hospitalares autônomos, cada fluxo usando o estilo de API que ele realmente pede.
> **Status:** planejamento — ainda sem implementação.
> **Dados sintéticos.** Nenhum dado real de paciente é usado, armazenado ou processado neste projeto.

## O problema

Um hospital opera sistemas autônomos, cada um responsável por um aspecto do cuidado ao paciente:

| Sistema | Responsabilidade |
|---|---|
| **EHR** (Registros Médicos Eletrônicos) | Repositório central: histórico, diagnósticos, terapias anteriores, alergias |
| **Laboratório** | Execução de análises e emissão de laudos |
| **Farmácia** | Estoque de medicamentos e prescrições |

Eles precisam conversar. A tentação é padronizar tudo em REST e seguir a vida — e é exatamente aí que a integração começa a apodrecer, porque os fluxos têm exigências opostas.

> **Nota de escopo.** O cenário original da disciplina inclui um quarto sistema, de **Agendamento**. Ele foi cortado deliberadamente: seu fluxo principal — agendamento urgente via WebSocket — demonstra a mesma capacidade que a notificação de resultado de exame do Laboratório. Seria 25% a mais de trabalho repetindo uma demonstração já existente. Nenhum padrão se perde com o corte. Retorna como extensão se houver fôlego ao final.

## Por que este domínio

Foi escolhido por três razões, e a terceira é a que mais importa:

1. É um domínio com **contextos limitados naturais** — cada sistema tem vocabulário próprio e dono próprio.
2. Tem **dado sensível de verdade**, o que torna autenticação, autorização, criptografia em trânsito e trilha de auditoria requisitos reais, não enfeite.
3. Tem uma **transação distribuída legítima**. A prescrição de um medicamento atravessa EHR → Farmácia → baixa de estoque. Se o estoque não atende, a prescrição precisa ser compensada. Isso justifica SAGA porque o negócio exige — não porque o padrão é bonito.

Esse terceiro ponto é deliberado. Demonstrar SAGA num domínio que não precisa dele prova o oposto de competência arquitetural.

## Mapa de decisões por fluxo

Cada fluxo usa um estilo diferente, e cada escolha aponta para a medição feita no [`api-styles-lab`](../api-styles-lab). A coluna **Lastro** diz o que sustenta cada linha hoje — e onde ainda não há número, diz isso também:

| Fluxo | Estilo | Por quê | Lastro |
|---|---|---|---|
| Prescrição: EHR → Farmácia | **RPC / gRPC** | É um comando, não um recurso: o contrato recusa em tempo de compilação uma chamada que tente criar um exame já concluído, coisa que um `POST` com corpo solto não consegue | Contrato demonstrado; payload 2,57× menor **sem compressão**, caindo para ~1,22× com gzip nos dois lados |
| Notificação de resultado de exame | **WebSocket** | O Laboratório empurra assim que fica pronto, em vez de o cliente perguntar em ciclo | **Ainda não medido** — a medição de notificação é o Plano 4 do lab |
| Solicitação de exames complementares | **GraphQL** | Uma requisição no lugar de cinco para montar a visão composta | 5 idas e voltas contra 1 — mas 59% da diferença de bytes vem de uma ordenação que falta no REST nível 2, não do estilo |
| Sincronização cadastral do paciente | **REST** | Recurso identificável por URL, CRUD puro, fácil de estender a novos sistemas | Os quatro níveis de Richardson implementados e comparados |

**Nenhuma dessas escolhas é justificada por latência**, e a palavra não aparece acima de propósito: o portfólio ainda não mediu latência em lugar nenhum. As duas medições publicadas são bytes de payload e contagem de idas e voltas. Quando o benchmark em k6 existir, esta tabela ganha a coluna — e não antes.

## Requisitos arquiteturais

Elicitados como **condutores arquiteturais**, no vocabulário da disciplina:

- **Segurança** — autenticação e autorização robustas, OAuth 2.0, criptografia em trânsito, validação rigorosa de entrada, auditoria contínua
- **Interoperabilidade** — sistemas heterogêneos, com novos sistemas previstos
- **Confiabilidade** — resultado de exame não pode se perder
- **Extensibilidade** — adicionar um novo sistema não pode exigir reescrever os existentes

## Padrões aplicados

| Padrão | Onde | Para quê |
|---|---|---|
| **SAGA** | Prescrição → estoque → dispensação | Consistência eventual sem transação distribuída; compensação quando o estoque falha |
| **CQRS** | Consultas analíticas sobre o histórico do paciente | Separar leitura pesada da escrita transacional |
| **API Gateway** | Entrada única | Autenticação antes de rotear para os serviços |
| **Database per Service** | Todos | Autonomia de dados; bases logicamente separadas (ver nota de persistência abaixo) |
| **Circuit Breaker** | Chamadas entre serviços | Impedir que um sistema lento derrube a cadeia |

As duas variantes de SAGA — **coreografia** e **orquestração** — serão implementadas e comparadas, não apenas citadas. Há uma eficiência deliberada nisso: coreografia é o padrão **Broker** e orquestração é o padrão **Mediator**, do Capítulo 6 do livro da disciplina. Uma implementação demonstra dois conteúdos da ementa.

A comparação entre elas não é sobre elegância. É a pergunta que se enfrenta em produção: **quando a saga falha no meio, qual das duas você consegue depurar?** Métrica: passos necessários para rastrear uma saga falha, e quem precisa conhecer quem.

### A sequência problema → solução

A espinha narrativa do repositório é deliberada:

1. **Database per Service** dá autonomia aos serviços
2. ...e **cria** o problema: consulta que cruza serviços deixa de ser um `JOIN`
3. **CQRS** resolve: um modelo de leitura para o histórico completo do paciente, alimentado por eventos dos três serviços

Demonstrar o problema que a própria decisão criou, e então resolvê-lo, convence mais que apresentar CQRS como escolha avulsa.

### Persistência: a distinção lógico × físico

Bases **logicamente** separadas, uma por serviço. **Fisicamente**, uma instância Postgres com schemas separados.

Isso contraria deliberadamente o impulso de subir três bancos distintos para parecer sofisticado. O material da disciplina é explícito: *"saber diferenciar a visão lógica da visão física é importante na arquitetura de microsserviços para evitar complexidade acidental na infraestrutura de dados."* Persistência poliglota sem necessidade é complexidade acidental com aparência de competência.

A decisão fica registrada em ADR, declarando o gatilho que justificaria separação física no futuro.

## Estrutura

Monorepo com **Yarn Workspaces**. A escolha é deliberada: monorepos são conteúdo do Módulo 1 (Unidade 3), e o Yarn Workspaces é uma das duas ferramentas citadas nominalmente ali, ao lado do Lerna. A estrutura do projeto demonstra um tópico da ementa com a ferramenta que a ementa indica.

Os ganhos listados na disciplina ficam verificáveis: alterar um contrato compartilhado e todos os serviços que o consomem **no mesmo commit**, sem coordenar commits entre repositórios; e versão uniforme de dependências de terceiros entre os pacotes.

```
apps/        → EHR, Farmácia, Laboratório, Gateway
packages/    → contratos compartilhados, tipos, utilitários
frontend/    → camada de apresentação em micro frontends
docs/        → documento de arquitetura e ADRs
```

## Documento de arquitetura

Este é o repositório que carrega o artefato completo: o **documento de arquitetura em 13 passos** do Capítulo 12 do livro da disciplina — visualização de negócio, condutores arquiteturais, estilo, plataforma, visualização lógica, topologia física, persistência, apresentação, segurança, interoperabilidade, manutenibilidade, alocação de componentes a nós físicos e provas de conceito.

É o que diferencia um sistema demonstrativo de um entregável de arquiteto.

## Origem acadêmica

- Módulo 2 — **Unidade 3**, exercício de integração hospitalar (cenário base deste repositório)
- Módulo 2 — **Unidade 4**, microsserviços, governança descentralizada, SAGA, CQRS, resiliência
- Módulo 2 — **Capítulo 12** do livro, documentação de arquiteturas
- Módulo 1 — **Unidade 3**, micro frontends e monorepos

## Relação com os outros repositórios

Este é o repositório de aplicação. Ele **consome as decisões** tomadas nos três labs:

- [`api-styles-lab`](../api-styles-lab) → justifica o estilo de API de cada fluxo
- [`micro-frontends-4-ways`](../micro-frontends-4-ways) → justifica a forma de integração do front-end
- [`clean-vs-ddd`](../clean-vs-ddd) → justifica a arquitetura interna dos serviços

## Marcos

Sistema distribuído tem apetite infinito, e inacabado vale menos que um lab pequeno e fechado. Cada marco abaixo é **entregável sozinho** — encerrando no Marco 2, o repositório continua coerente: delimitado, não abandonado.

| Marco | Entrega | Vale sozinho? |
|---|---|---|
| **1 · Fundação** | Documento de arquitetura passos 1–4, monorepo, contratos compartilhados | Sim — o documento já é portfólio |
| **2 · Núcleo transacional** | EHR + Farmácia + SAGA nas duas variantes | Sim — é a peça mais forte |
| **3 · Integração** | Laboratório + os 4 estilos aplicados + Gateway com autenticação | Sim |
| **4 · Leitura e apresentação** | CQRS + micro frontends + trilha de auditoria | Sim |
| **5 · Documento completo** | Passos 5–13 | Fecha o conjunto |

Cada marco vira uma tag no git e uma seção deste README.

### Detalhamento

- [ ] **M1** — Documento passos 1 a 4 (negócio, condutores, estilo, plataforma)
- [ ] **M1** — Contextos limitados e linguagem ubíqua do domínio clínico
- [ ] **M1** — Contratos compartilhados entre serviços
- [ ] **M2** — EHR e Farmácia, cada um com sua base lógica
- [ ] **M2** — SAGA de prescrição em coreografia
- [ ] **M2** — SAGA de prescrição em orquestração
- [ ] **M2** — Comparação de depurabilidade entre as duas
- [ ] **M3** — Laboratório
- [ ] **M3** — Os 4 estilos de API aplicados aos fluxos
- [ ] **M3** — API Gateway com OAuth 2.0 / JWT
- [ ] **M4** — CQRS para histórico do paciente
- [ ] **M4** — RBAC: médico, farmacêutico, paciente
- [ ] **M4** — Trilha de auditoria (LGPD)
- [ ] **M4** — Camada de apresentação em micro frontends
- [ ] **M5** — Documento de arquitetura passos 5 a 13
- [ ] `docker-compose.yml` — subir a plataforma inteira com um comando

## Explicitamente fora de escopo

Não é um EHR de verdade. Sem Kubernetes — `docker-compose` basta, e k8s seria um segundo projeto. Sem lógica clínica além do que a demonstração exige. Sem capricho de UI: o front existe para provar integração, não design.

## Stack

TypeScript · NestJS · React · Vue · PostgreSQL · broker de mensageria · Docker Compose · **Yarn 4 Workspaces**

## Como rodar

Ainda não aplicável — o repositório está na fase de definição de escopo.
