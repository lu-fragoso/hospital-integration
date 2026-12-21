# Hospital Integration Platform

> Integração entre quatro sistemas hospitalares autônomos, cada fluxo usando o estilo de API que ele realmente pede.
> **Status:** planejamento — ainda sem implementação.
> **Dados sintéticos.** Nenhum dado real de paciente é usado, armazenado ou processado neste projeto.

## O problema

Um hospital opera quatro sistemas autônomos, cada um responsável por um aspecto do cuidado ao paciente:

| Sistema | Responsabilidade |
|---|---|
| **EHR** (Registros Médicos Eletrônicos) | Repositório central: histórico, diagnósticos, terapias anteriores, alergias |
| **Agendamento** | Consultas, exames clínicos e intervenções cirúrgicas |
| **Laboratório** | Execução de análises e emissão de laudos |
| **Farmácia** | Estoque de medicamentos e prescrições |

Eles precisam conversar. A tentação é padronizar tudo em REST e seguir a vida — e é exatamente aí que a integração começa a apodrecer, porque os fluxos têm exigências opostas.

## Por que este domínio

Foi escolhido por três razões, e a terceira é a que mais importa:

1. É um domínio com **contextos limitados naturais** — cada sistema tem vocabulário próprio e dono próprio.
2. Tem **dado sensível de verdade**, o que torna autenticação, autorização, criptografia em trânsito e trilha de auditoria requisitos reais, não enfeite.
3. Tem uma **transação distribuída legítima**. A prescrição de um medicamento atravessa EHR → Farmácia → baixa de estoque. Se o estoque não atende, a prescrição precisa ser compensada. Isso justifica SAGA porque o negócio exige — não porque o padrão é bonito.

Esse terceiro ponto é deliberado. Demonstrar SAGA num domínio que não precisa dele prova o oposto de competência arquitetural.

## Mapa de decisões por fluxo

Cada fluxo usa um estilo diferente — e cada escolha aponta para a medição feita no [`api-styles-lab`](../api-styles-lab):

| Fluxo | Estilo | Por quê |
|---|---|---|
| Prescrição: EHR → Farmácia | **RPC / gRPC** | Invocação direta de procedimento remoto, baixa latência, execução confiável de uma ação crítica |
| Agendamento urgente | **WebSocket** | Comunicação bidirecional em tempo real; coordenação imediata entre Agendamento e EHR |
| Notificação de resultado de exame | **WebSocket** | O Laboratório empurra o resultado assim que fica pronto, sem o cliente ficar perguntando |
| Solicitação de exames complementares | **GraphQL** | O EHR consulta exatamente os campos de que precisa, sem trafegar o laudo inteiro |
| Sincronização cadastral do paciente | **REST** | Estrutura clara por endpoints, padronizada, fácil de estender a novos sistemas |

## Requisitos arquiteturais

Elicitados como **condutores arquiteturais**, no vocabulário da disciplina:

- **Segurança** — autenticação e autorização robustas, OAuth 2.0, criptografia em trânsito, validação rigorosa de entrada, auditoria contínua
- **Interoperabilidade** — quatro sistemas heterogêneos, com novos sistemas previstos
- **Confiabilidade** — resultado de exame não pode se perder
- **Extensibilidade** — adicionar um quinto sistema não pode exigir reescrever os quatro existentes

## Padrões aplicados

| Padrão | Onde | Para quê |
|---|---|---|
| **SAGA** | Prescrição → estoque → dispensação | Consistência eventual sem transação distribuída; compensação quando o estoque falha |
| **CQRS** | Consultas analíticas sobre o histórico do paciente | Separar leitura pesada da escrita transacional |
| **API Gateway** | Entrada única | Autenticação antes de rotear para os serviços |
| **Database per Service** | Todos | Autonomia de dados; persistência poliglota onde fizer sentido |
| **Circuit Breaker** | Chamadas entre serviços | Impedir que um sistema lento derrube a cadeia |

As duas variantes de SAGA — **coreografia** e **orquestração** — serão implementadas e comparadas, não apenas citadas.

## Estrutura

Monorepo, usando workspaces. A escolha é deliberada: monorepos são conteúdo do Módulo 1 (Unidade 3), então a própria estrutura do projeto demonstra um tópico da ementa em vez de ser apenas conveniência.

```
apps/        → EHR, Agendamento, Laboratório, Farmácia, Gateway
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

## Roadmap

- [ ] Documento de arquitetura — passos 1 a 4 (negócio, condutores, estilo, plataforma)
- [ ] Modelagem dos contextos limitados e linguagem ubíqua do domínio clínico
- [ ] Contratos compartilhados entre serviços
- [ ] Os quatro serviços, cada um com sua base de dados
- [ ] API Gateway com autenticação
- [ ] SAGA de prescrição — coreografia e orquestração
- [ ] CQRS para consulta de histórico
- [ ] Camada de apresentação em micro frontends
- [ ] Trilha de auditoria e tratamento de dado sensível
- [ ] Documento de arquitetura — passos 5 a 13
- [ ] `docker-compose.yml` — subir a plataforma inteira com um comando

## Stack

TypeScript · NestJS · React · PostgreSQL · broker de mensageria · Docker Compose

## Como rodar

Ainda não aplicável — o repositório está na fase de definição de escopo.
