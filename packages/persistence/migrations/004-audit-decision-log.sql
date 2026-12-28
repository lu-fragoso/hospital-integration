-- apply-as: audit_owner
--
-- ESTA MIGRATION NÃO CONCEDE NADA, E A AUSÊNCIA É O TESTE.
--
-- Ela existe para exercitar a escolha feita em `003-audit-append-only.sql`: se
-- `ALTER DEFAULT PRIVILEGES` funciona como se espera, `ehr_app` consegue
-- inserir nesta tabela sem que uma linha de `GRANT` tenha sido escrita para
-- ela — e continua sem conseguir `UPDATE` nem `DELETE`. Se não funcionasse, a
-- aplicação descobriria na primeira escrita em produção.
--
-- Sem este arquivo, a decisão entre "conceder em cada migration" e "default
-- privileges" seria uma opinião registrada num comentário. Com ele, é um teste
-- que fica vermelho — ver `role-isolation.spec.ts`, bloco
-- "a table created by a later migration".
--
-- O conteúdo é o que a Fase 3 vai usar: a decisão de autorização por si só,
-- separada do acesso ao recurso, porque "negado" também é evento de auditoria.

CREATE TABLE audit.decision_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subject      text NOT NULL,
  policy       text NOT NULL,
  decision     text NOT NULL CHECK (decision IN ('allow', 'deny')),
  occurred_at  timestamptz NOT NULL DEFAULT now()
);
