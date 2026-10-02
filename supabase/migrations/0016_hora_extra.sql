-- Permite lançar "hora extra" em Faltas e ajustes, independente da carga horária do funcionário.
--   minutos_extra preenchido  -> soma esses minutos como horas positivas no dia (com ou sem
--                                marcação batida).
--   minutos_extra em branco   -> o dia inteiro fica sem meta: tudo o que foi batido conta como
--                                hora positiva (ex.: feriado trabalhado).
-- Sábado e domingo já são tratados automaticamente como dia sem meta pelo cálculo do app — não
-- dependem desta migration nem de lançamento nenhum.
alter table treatments drop constraint if exists treatments_kind_check;
alter table treatments add constraint treatments_kind_check
  check (kind in ('falta', 'inclusao', 'carga_reduzida', 'home_office', 'hora_extra'));
alter table treatments add column if not exists minutos_extra integer;
