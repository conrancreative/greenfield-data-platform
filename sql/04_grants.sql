-- ============================================================================
-- API role grants for custom schemas (core, mart)
-- Supabase auto-grants these only for `public`; custom schemas need them
-- explicitly or the REST API returns 403 "permission denied for schema".
--
-- anon/authenticated: read-only. service_role: read + write (used by ingest).
-- ============================================================================

grant usage on schema core, mart to anon, authenticated, service_role;

-- reads
grant select on all tables in schema core to anon, authenticated, service_role;
grant select on all tables in schema mart to anon, authenticated, service_role;

-- writes (ingest, future manual-entry) — service_role only
grant insert, update, delete on all tables in schema core to service_role;
grant usage on all sequences in schema core to service_role;

-- apply the same automatically to tables/views created in the future
alter default privileges in schema core
  grant select on tables to anon, authenticated, service_role;
alter default privileges in schema core
  grant insert, update, delete on tables to service_role;
alter default privileges in schema core
  grant usage on sequences to service_role;
alter default privileges in schema mart
  grant select on tables to anon, authenticated, service_role;
