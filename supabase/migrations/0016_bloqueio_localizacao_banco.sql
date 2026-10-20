-- Bloqueio de ponto por localização também no banco, não só no navegador.
--
-- Até aqui a checagem de raio da sede existia só na tela de bater ponto, e com a lista de sedes
-- carregada quando a página abria: quem estava com o app aberto antes de o admin marcar
-- "bloquear fora do local" (ou com uma versão antiga do site em cache) batia de qualquer lugar.
-- Este trigger recusa a marcação direto no banco, então vale pra qualquer versão do app.
--
-- Rode este script inteiro no SQL Editor do Supabase.

-- 1) Corrige a coordenada da sede de João Pessoa. A que estava salva (buscada pelo endereço)
--    ficava ~570 m do escritório: com ela, ligar o bloqueio barraria todo mundo. A nova é a
--    mediana de onde o pessoal de lá bateu o ponto em outubro/2026 (96% das marcações ficam a
--    menos de 150 m dela). Confira no mapa antes de rodar:
--    https://www.google.com/maps?q=-7.1461958,-34.8490735
update sedes set latitude = -7.1461958, longitude = -34.8490735
where cidade = 'João Pessoa';

-- 2) Trigger que recusa a marcação fora do raio.
create or replace function public.validar_localizacao_ponto()
returns trigger
language plpgsql
as $$
declare
  emp       employees%rowtype;
  sede      sedes%rowtype;
  dia       date;
  raio      numeric;
  distancia numeric;
begin
  -- Marcação incluída pelo administrador (Faltas e ajustes) não tem localização — não se aplica.
  -- O app do funcionário sempre manda latitude/longitude (sem elas ele nem tenta registrar).
  if new.latitude is null or new.longitude is null then
    return new;
  end if;

  select * into emp from employees where cpf = new.cpf;
  if not found or coalesce(emp.home_office, false) then
    return new;
  end if;

  -- Home office pontual naquele dia (lançado em Faltas e ajustes).
  dia := (new.time at time zone 'America/Sao_Paulo')::date;
  if exists (select 1 from treatments where cpf = new.cpf and date = dia and kind = 'home_office') then
    return new;
  end if;

  select * into sede from sedes where cidade = emp.cidade;
  if not found or not coalesce(sede.bloqueio_localizacao_ativo, false) then
    return new;
  end if;

  if sede.latitude is null or sede.longitude is null then
    raise exception 'O bloqueio por localização está ativo, mas a sede ainda não tem o local configurado. Avise o administrador.';
  end if;

  -- Distância em metros (haversine), a mesma conta do app (distanceMeters em src/lib/geo.js).
  distancia := 2 * 6371000 * asin(sqrt(
    power(sin(radians(new.latitude - sede.latitude) / 2), 2)
    + cos(radians(sede.latitude)) * cos(radians(new.latitude))
      * power(sin(radians(new.longitude - sede.longitude) / 2), 2)
  ));
  raio := coalesce(nullif(sede.raio_metros, 0), 150);

  if distancia > raio then
    raise exception 'Você está a %m do local exigido pra bater o ponto (máximo permitido: %m). Ponto não registrado.',
      round(distancia), raio;
  end if;

  return new;
end;
$$;

drop trigger if exists punches_bloqueio_localizacao on public.punches;
create trigger punches_bloqueio_localizacao
  before insert on public.punches
  for each row execute function public.validar_localizacao_ponto();
