-- Parent portal, step 1 of 2: add the 'parent' role.
--
-- Run THIS file on its own first, then run migration_23_parent_portal.sql.
-- (Postgres does not let a newly added enum value be used in the same
-- script that adds it, so the two steps must be separate runs.)
-- Safe to run more than once.

alter type public.user_role add value if not exists 'parent';
