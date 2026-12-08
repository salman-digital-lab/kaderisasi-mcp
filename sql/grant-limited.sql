-- Grants for kaderisasi_mcp_limited, the database user behind the connector's
-- "limited" tier (every admin role except Super Admin). It may SELECT only the
-- tables listed in `allowed` below, minus secret columns. Everything else in
-- public stays unreadable, including tables added by later migrations.
--
-- Run as the database owner or a superuser, once per database (dev and prod
-- separately). Safe to re-run; re-run it after changing the list. Create the
-- login first, with a generated password:
--
--   CREATE ROLE kaderisasi_mcp_limited LOGIN PASSWORD '<generated>' NOSUPERUSER
--     NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
--
-- The role must not be a member of any other role.
--
-- Not readable on purpose:
--   * ruang_curhats (counseling), member_audit_logs
--   * admin_users, admin_auth_identities, admin_refresh_tokens, tickets
--   * custom_form_sessions, public_user_email_changes (tokens and codes)
--   * adonis_schema, adonis_schema_versions
--   * columns named like password / secret / token / *_hash
--
-- The script prints a NOTICE for every table that is neither allowed nor in
-- the list above, so a table from a new migration is noticed, not exposed.

ALTER ROLE kaderisasi_mcp_limited SET default_transaction_read_only = on;
ALTER ROLE kaderisasi_mcp_limited SET statement_timeout = '20s';
ALTER ROLE kaderisasi_mcp_limited SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE kaderisasi_mcp_limited SET search_path = public;
ALTER ROLE kaderisasi_mcp_limited CONNECTION LIMIT 10;

DO $$
DECLARE
  reader constant text := 'kaderisasi_mcp_limited';
  allowed constant text[] := ARRAY[
    'achievements', 'activities', 'activity_course_progress', 'activity_courses',
    'activity_registrations', 'activity_scoring_publications',
    'activity_scoring_rubrics', 'announcement_recipients', 'announcements',
    'calendar_events', 'certificate_approvals', 'certificate_templates', 'cities',
    'club_course_progress', 'club_courses', 'club_member_roles',
    'club_registrations', 'clubs', 'countries', 'course_documents',
    'course_lesson_progress', 'course_lessons', 'courses',
    'custom_form_attachments', 'custom_form_responses', 'custom_forms',
    'issued_certificates', 'legacy_members', 'monthly_leaderboards',
    'p3ri_registrations', 'perintis_journals', 'perintis_participants',
    'perintis_session_reports', 'profiles', 'provinces', 'public_users',
    'talent_assessment_drafts', 'talent_assessment_results', 'universities', 'urls'
  ];
  denied constant text[] := ARRAY[
    'ruang_curhats', 'member_audit_logs', 'admin_users', 'admin_auth_identities',
    'admin_refresh_tokens', 'tickets', 'custom_form_sessions',
    'public_user_email_changes', 'adonis_schema', 'adonis_schema_versions'
  ];
  hidden_columns constant text :=
    '^(password|.*_password|secret|.*_secret|token|.*_token|.*_hash)$';
  t record;
  every_column text;
  readable text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
    WHERE r.rolname = reader
  ) THEN
    RAISE EXCEPTION '% is a member of another role; revoke that first', reader;
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), reader);
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', reader);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', reader);

  FOR t IN
    SELECT c.oid, c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
    ORDER BY c.relname
  LOOP
    -- Start from nothing: table and column privileges are separate.
    EXECUTE format('REVOKE ALL ON public.%I FROM %I', t.relname, reader);
    SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum),
           string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum)
             FILTER (WHERE a.attname !~* hidden_columns)
      INTO every_column, readable
    FROM pg_attribute a
    WHERE a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped;
    IF every_column IS NOT NULL THEN
      EXECUTE format('REVOKE ALL (%s) ON public.%I FROM %I', every_column, t.relname, reader);
    END IF;

    IF t.relname = ANY (allowed) THEN
      IF readable = every_column THEN
        EXECUTE format('GRANT SELECT ON public.%I TO %I', t.relname, reader);
      ELSIF readable IS NOT NULL THEN
        -- Column grants: a column added later stays hidden until the next run.
        EXECUTE format('GRANT SELECT (%s) ON public.%I TO %I', readable, t.relname, reader);
      END IF;
    ELSIF NOT t.relname = ANY (denied) THEN
      RAISE NOTICE 'not granted (add to allowed or denied): %', t.relname;
    END IF;
  END LOOP;
END
$$;
