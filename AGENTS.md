# kaderisasi-mcp rules

Read-only MCP server for a Claude custom connector over the shared Kaderisasi
PostgreSQL database. When working in the full workspace, also read `../AGENTS.md`.
`README.md` explains auth, the tiers, the read-only locks and setup.

- **Never add a tool that writes**, calls the admin/web APIs with side effects,
  or reads outside `DB_SCHEMA`. All database access goes through `readOnly()`
  in `src/db.ts`.
- Auth is OAuth 2.1 with Google sign-in for active admins (`src/oauth.ts`).
  The tier follows the admin dashboard role: Super Admin is `full`, every other
  role is `limited`. Never put the tier in a token; it is read from
  `admin_users` on use.
- Tiers are enforced by PostgreSQL, one login and pool per tier (`createDbs`).
  `full` uses the admin API's `DB_*` credentials; `limited` uses
  `kaderisasi_mcp_limited`. Never use `SET ROLE` or SQL parsing to restrict a
  tier, and never let a request without a `full` tier reach the full pool.
- `sql/grant-limited.sql` is the limited tier's allowlist. Schema changes come
  from Ace migrations in `../kaderisasi-admin-be`; after one that adds a table
  or column the limited tier should read, add it there and ask the DB owner to
  re-run the script. Nothing else here needs updating.
- Secrets (`MCP_SIGNING_KEY`, DB passwords) come from the environment only.
- The server is stateless and keeps no store of its own: OAuth clients, codes
  and tokens are signed blobs.
- Node 24 runs `.ts` directly: erasable syntax only, `.ts` import extensions.
- Checks: `npm run typecheck`, `npm test`, `npm run format:check`.
- End-to-end flow: `npm run test:flow` with `DB_*` in the environment.
- `src/glossary.ts` maps the admin dashboard's wording (menu names, column titles,
  status labels) to tables and stored codes, so Claude answers in dashboard terms.
  When `../kaderisasi-admin-fe` renames a menu or label, or a new status code
  appears, update it there too.
