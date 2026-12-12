-- Database roles. Run once per PostgreSQL cluster by a superuser, passing
-- the passwords as psql variables:
--   psql -v owner_pw=... -v app_pw=... -f scripts/roles.sql
--
-- solven_owner  owns the schema; used only for migrations and operator commands
-- solven_app    used by the running API; subject to row-level security and
--               holding only the table privileges that migrations grant it

\set ON_ERROR_STOP on
-- Keep the password statements out of the server log, even when one fails.
set log_statement = 'none';
set log_min_error_statement = 'panic';

create role solven_owner login nosuperuser nocreatedb nocreaterole nobypassrls noreplication password :'owner_pw';
create role solven_app login nosuperuser nocreatedb nocreaterole nobypassrls noreplication password :'app_pw';
alter role solven_app set statement_timeout = '10s';
alter role solven_app set lock_timeout = '5s';
alter role solven_app set idle_in_transaction_session_timeout = '15s';
