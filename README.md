# kaderisasi-mcp

Read-only [MCP](https://modelcontextprotocol.io) server over the Kaderisasi
PostgreSQL database, so Claude can answer questions about Kaderisasi data
through a **custom connector** (claude.ai → Settings → Connectors → Add custom
connector).

- Connector URL: `https://<PUBLIC_URL host>/mcp`
- Tools: `dashboard_glossary`, `list_tables`, `describe_table`, `query` (one
  SELECT per call)
- Who can connect: active admins, through Google sign-in (same Google client as
  the admin dashboard). What they can read follows their dashboard role.

## Tiers

| Tier      | Who                                      | Reads with                                   | Sees                                                                       |
| --------- | ---------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------- |
| `full`    | Super Admin (primary or additional role) | `DB_USER`, the admin API's credentials       | Everything in `public`, including counseling and password and token hashes |
| `limited` | Every other active admin role            | `DB_LIMITED_USER` (`kaderisasi_mcp_limited`) | Only the tables allowed in `sql/grant-limited.sql`, without secret columns |

The limited tier cannot read counseling (`ruang_curhats`), the member audit
log, admin accounts and role requests (`admin_users`, `admin_auth_identities`,
`admin_refresh_tokens`, `tickets`), `custom_form_sessions`,
`public_user_email_changes`, or any column named like `password`, `secret`,
`token` or `*_hash`. Member contact details in `profiles` are readable.

The tier is enforced by PostgreSQL, not by this server: `query` takes free
SQL, so each tier has its own database login and connection pool, and the
limited login simply has no grant on the rest. `list_tables` and
`describe_table` show only what the login can read. The server never switches
roles on a shared connection (`SET ROLE` can be undone from inside a query).

Without `DB_LIMITED_USER` there is no limited tier and only Super Admins can
sign in.

## How it stays read-only

1. **Read-only transaction.** Every call runs in `BEGIN READ ONLY … ROLLBACK`
   with `statement_timeout` and `search_path` set locally.
2. **Single SELECT.** `query` only accepts `SELECT`/`WITH`/`VALUES`/`TABLE`,
   wraps it in a subquery with a row cap, and sends it with the extended
   protocol, which rejects a second statement.
3. **Limited tier only: database user.** `kaderisasi_mcp_limited` has only
   `SELECT` grants and `default_transaction_read_only = on`.

Only the `public` schema is exposed (`DB_SCHEMA`).

## Auth

The server is its own OAuth 2.1 authorization server (dynamic client
registration + PKCE), as Claude connectors require. It stores nothing:
clients, codes and tokens are HMAC-signed with `MCP_SIGNING_KEY`.

- Sign-in page: Google Identity Services button → ID token verified against
  Google's keys → admin looked up by Google identity, then by email.
- Must be an active admin. The tier is not in the token: it is read from the
  admin's current role on every token refresh and at least every minute while
  tokens are used, so deactivating the admin or changing the role takes effect
  within a minute.
- Access tokens last 1 hour, refresh tokens 30 days. Rotating
  `MCP_SIGNING_KEY` signs every client out.
- Redirect URIs must be on `MCP_ALLOWED_REDIRECT_HOSTS` (default
  `claude.ai,claude.com`).

There is no API key any more; `/mcp/<key>` URLs stop working.

## Setup

### 1. Limited database user (once per database, by the DB owner)

```sql
CREATE ROLE kaderisasi_mcp_limited LOGIN PASSWORD '<generated>' NOSUPERUSER
  NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
```

Then run `sql/grant-limited.sql` as the owner. It is an allowlist: a table
from a later migration stays hidden, and the script prints a `NOTICE` for each
table that is in neither of its lists. To expose a new table (or a new column
on a table that has secret columns), add it to the script and re-run it.

Skip this step to run with Super Admins only.

### 2. Google client

Add the server's origin (for example `https://mcp-kaderisasi.salmanitb.com`)
to **Authorized JavaScript origins** of the admin dashboard's Google OAuth
client. No client secret is needed.

### 3. Deploy (Coolify)

Live as `kaderisasi-mcp-prod` (`khorpktuvc1aelfz3xzlavca`) in project
"Kaderisasi Web" → production on BMKA Main Server, at
`https://mcp-kaderisasi.salmanitb.com`. Pushing `main` doesn't auto-deploy;
run `coolify deploy uuid khorpktuvc1aelfz3xzlavca`. The image ships `curl`
because Coolify's health check needs it. Env vars are runtime-only.

For a new install:

Dockerfile build, container port `3020`, health check `GET /health`. Set the
variables from `.env.example`: the same `DB_*` values as the admin API,
`PUBLIC_URL`, `GOOGLE_CLIENT_ID`, `MCP_SIGNING_KEY` (`openssl rand -hex 32`)
and, for the limited tier, `DB_LIMITED_USER` / `DB_LIMITED_PASSWORD`.

### 4. Connect Claude

claude.ai → Settings → Connectors → Add custom connector → Name
`Kaderisasi`, URL `https://<host>/mcp` → sign in with Google as an admin.

## Development

```sh
npm ci
cp .env.example .env   # fill in; for local use PUBLIC_URL=http://localhost:3020
npm run dev
npm test               # unit tests, no DB
npm run typecheck
npm run format:check
```

`npm run test:flow` runs the full OAuth + tool flow against a real database
with Google sign-in stubbed. It needs `DB_*` in the environment, picks an
active Super Admin and another active admin from `admin_users` itself, and
only reads. The limited-tier checks run only when `DB_LIMITED_USER` is set.

Node 24 runs the TypeScript sources directly (type stripping); there is no
build step. Keep to erasable TypeScript syntax (no enums, namespaces or
parameter properties).
