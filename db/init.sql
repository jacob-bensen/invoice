-- One-time bootstrap for a fresh environment. NOT a migration — do not run
-- against an existing database. Creates the `invoice` database and the
-- `invoice_app` role the application connects as.
--
-- Usage:
--   psql -U postgres -f db/init.sql
-- After this completes, set DATABASE_URL and run `npm run db:migrate` to create the
-- tables.

create user invoice_app with password 'password'; -- replace with a real password
create database invoice owner invoice_app;
