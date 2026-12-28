# Passo 1 — Visualização de negócio

**Situação: pronto.** Escrito na Fase 0, porque é entrada e não relato.

## O negócio

Um hospital de médio porte opera três sistemas de informação que nasceram em
momentos diferentes, com donos diferentes e vocabulários diferentes:

| Sistema | Dono organizacional | O que ele é a fonte da verdade sobre |
|---|---|---|
| **EHR** — prontuário eletrônico | Corpo clínico | Paciente, histórico, diagnóstico, alergia, **prescrição** |
| **Farmácia** | Farmácia hospitalar | Catálogo de medicamento, **estoque**, reserva, dispensação |
| **Laboratório** | Patologia clínica | Requisição de exame, execução, **laudo** |

Cada um é fonte da verdade sobre o seu próprio assunto, e **nenhum** é fonte da
verdade sobre o assunto do outro. É daí que vem o desenho inteiro: um sistema
que precisasse ler a tabela do outro para funcionar não teria contexto limitado
nenhum, teria uma tabela compartilhada com três donos.

## Os processos de negócio que este repositório atende

**1. Prescrever um medicamento.** O médico, no prontuário, prescreve para um
paciente. A Farmácia precisa reservar o estoque, dispensar e informar de volta.
Se o estoque não atende, **a prescrição não pode ficar pendurada**: ela precisa
ser marcada como não atendida e o prescritor precisa saber.

Este é o processo que justifica a SAGA, e ele a justifica por uma razão de
negócio e não de catálogo de padrões: a reserva de estoque e o estado da
prescrição vivem em serviços diferentes, com donos diferentes, e não existe uma
transação que abranja os dois.

**2. Solicitar e receber um exame.** O médico solicita; o Laboratório executa e
emite laudo. Quando o laudo fica pronto, **quem pediu precisa saber sem ficar
perguntando** — é o fluxo que justifica notificação empurrada em vez de consulta
em ciclo.

**3. Consultar o histórico completo de um paciente.** Prescrições, dispensações
e exames, juntos, numa visão só. Este é o processo que **o desenho quebra de
propósito**: com um banco por serviço, a consulta que era um `JOIN` deixa de
existir. A demonstração desse custo é o artefato central da narrativa do
repositório, e ela vem **antes** da solução.

**4. Cadastrar e sincronizar um paciente.** Fluxo CRUD, previsível, estável, e
é o único dos quatro em que a escolha de estilo é por uniformidade.

## Atores

| Ator | O que ele faz | O que ele NUNCA pode ver |
|---|---|---|
| **Médico** | Prescreve, solicita exame, lê prontuário | Prontuário de paciente que não está sob sua responsabilidade |
| **Farmacêutico** | Dispensa, gerencia estoque | Prontuário clínico |
| **Paciente** | Lê o próprio registro | Qualquer registro que não seja o seu |
| **Sistema externo** | Integra-se pelas APIs públicas | Qualquer coisa fora do contrato publicado |

A coluna da direita não é decoração: ela é a matriz de testes de autorização da
Fase 3, e o caso que todo mundo esquece — **médico lendo paciente que não é
dele** — está nela de propósito.

## O que o negócio exige, em uma frase cada

- A prescrição que não pode ser atendida **tem de voltar atrás de verdade**, e
  alguém tem de ser avisado.
- Resultado de exame **não se perde**, mesmo que o destinatário esteja fora do ar
  no instante em que ele fica pronto.
- Quem acessou qual prontuário, e quando, **fica registrado de forma que ninguém
  consiga apagar** — nem a própria aplicação.
- Um quarto sistema entra sem reescrever os três que já existem.

## O que este repositório explicitamente não é

Não é um EHR. Não tem lógica clínica além do mínimo para as invariantes de
prescrição existirem. Os dados são **sintéticos** e as listas de nomes,
medicamentos e identificadores são fechadas e versionadas — nenhum nome, CRM ou
laudo pode coincidir com pessoa real.
