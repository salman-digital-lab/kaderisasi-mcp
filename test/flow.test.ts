// End-to-end OAuth + MCP flow against a real database, with Google sign-in
// stubbed. Needs DB_* env (any database with the Kaderisasi schema); it picks
// an active Super Admin and an active non-Super-Admin from admin_users itself.
// The limited-tier checks also need DB_LIMITED_USER / DB_LIMITED_PASSWORD
// (sql/grant-limited.sql applied). Only reads. Run: npm run test:flow
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { closeDbs, createDbs, readOnly, type Dbs } from "../src/db.ts";
import type { GoogleIdentity } from "../src/oauth.ts";

const skip = !process.env.DB_HOST;
const redirectUri = "https://claude.ai/api/mcp/auth_callback";

let server: Server;
let dbs: Dbs;
let base = "";
let superAdmin: string | undefined;
let otherAdmin: string | undefined;

before(async () => {
  if (skip) return;
  // Reserve a port first so PUBLIC_URL matches what the test calls.
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  base = `http://localhost:${port}`;
  const config = loadConfig({
    ...process.env,
    PORT: String(port),
    PUBLIC_URL: base,
    MCP_SIGNING_KEY: randomBytes(32).toString("hex"),
    GOOGLE_CLIENT_ID: "test-client",
  });
  dbs = createDbs(config);
  const isSuper = `COALESCE(role_code = 'super_admin'
    OR 'super_admin' = ANY(additional_role_codes), false)`;
  const pick = (where: string) =>
    readOnly(dbs.full, async (client) => {
      const result = await client.query(
        `SELECT normalized_email FROM admin_users
         WHERE is_active AND ${where} ORDER BY id LIMIT 1`,
      );
      return result.rows[0]?.normalized_email as string | undefined;
    });
  superAdmin = await pick(isSuper);
  otherAdmin = await pick(`NOT ${isSuper}`);
  // The stub treats the credential as "subject|email".
  const verifyGoogle = async (credential: string): Promise<GoogleIdentity> => {
    const [subject, email] = credential.split("|");
    if (!subject || !email) throw new Error("bad credential");
    return { subject, email };
  };
  server = createApp(config, dbs, verifyGoogle).listen(port);
});

after(async () => {
  if (skip) return;
  await new Promise((r) => server.close(r));
  await closeDbs(dbs);
});

async function register(): Promise<{ client_id: string }> {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

async function signIn(clientId: string, email: string) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URL(`${base}/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "read",
  }).toString();
  const page = await (await fetch(authorize)).text();
  const request = /name="request" value="([^"]+)"/.exec(page)?.[1];
  assert.ok(request, "sign-in page carries the signed request");
  const res = await fetch(`${base}/oauth/google`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      credential: `sub-${randomBytes(8).toString("hex")}|${email}`,
      request,
    }).toString(),
  });
  return { res, verifier };
}

async function token(body: Record<string, string>) {
  return fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
}

async function rpc(accessToken: string | null, method: string, params = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return {
    status: res.status,
    body: res.status === 200 ? await res.json() : null,
  };
}

type ToolResult = { isError?: boolean; content: { text: string }[] };

function caller(access: string) {
  return async (name: string, args = {}) => {
    const r = await rpc(access, "tools/call", { name, arguments: args });
    return r.body.result as ToolResult;
  };
}

async function accessTokenFor(email: string): Promise<string> {
  const client = await register();
  const { res, verifier } = await signIn(client.client_id, email);
  assert.equal(res.status, 302);
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
  const tokens = await (
    await token({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      client_id: client.client_id,
    })
  ).json();
  return tokens.access_token;
}

test("a Super Admin gets the full read-only flow", { skip }, async (t) => {
  assert.ok(superAdmin, "the database has an active Super Admin");
  const meta = await (
    await fetch(`${base}/.well-known/oauth-authorization-server`)
  ).json();
  assert.equal(meta.registration_endpoint, `${base}/register`);
  const resourceMeta = await fetch(
    `${base}/.well-known/oauth-protected-resource/mcp`,
  );
  assert.equal(resourceMeta.status, 200);

  assert.equal((await rpc(null, "tools/list")).status, 401);
  assert.equal((await rpc("forged.token", "tools/list")).status, 401);

  const client = await register();
  const { res, verifier } = await signIn(client.client_id, superAdmin);
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get("location")!);
  assert.equal(location.origin + location.pathname, redirectUri);
  assert.equal(location.searchParams.get("state"), "xyz");
  const code = location.searchParams.get("code")!;

  const exchange = {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    client_id: client.client_id,
  };
  const wrongVerifier = await token({
    ...exchange,
    code_verifier: "x".repeat(43),
  });
  assert.equal(wrongVerifier.status, 400);
  const tokens = await (await token(exchange)).json();
  assert.ok(tokens.access_token);
  assert.equal((await token(exchange)).status, 400, "code is single-use");

  const refreshed = await token({
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: client.client_id,
  });
  assert.equal(refreshed.status, 200);
  assert.equal(
    (await rpc(tokens.refresh_token, "tools/list")).status,
    401,
    "a refresh token is not an access token",
  );

  const access = tokens.access_token as string;
  const call = caller(access);

  await t.test("tools are listed as read-only", async () => {
    const list = await rpc(access, "tools/list");
    const names = list.body.result.tools.map((x: { name: string }) => x.name);
    assert.deepEqual(names.sort(), [
      "dashboard_glossary",
      "describe_table",
      "list_tables",
      "query",
    ]);
    for (const tool of list.body.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
    }
  });

  await t.test("list_tables and describe_table", async () => {
    const tables = JSON.parse((await call("list_tables")).content[0].text);
    for (const name of ["profiles", "ruang_curhats", "admin_users"]) {
      assert.ok(
        tables.some((x: { table: string }) => x.table === name),
        name,
      );
    }
    const profiles = JSON.parse(
      (await call("describe_table", { table: "profiles" })).content[0].text,
    );
    assert.ok(profiles.columns.length > 3);
    assert.equal(
      (await call("describe_table", { table: "nope" })).isError,
      true,
    );
  });

  await t.test("query returns rows and caps them", async () => {
    const r = JSON.parse(
      (await call("query", { sql: "select count(*) as n from profiles;" }))
        .content[0].text,
    );
    assert.deepEqual(r.columns, ["n"]);
    const capped = JSON.parse(
      (
        await call("query", {
          sql: "select g from generate_series(1, 50) g",
          max_rows: 10,
        })
      ).content[0].text,
    );
    assert.equal(capped.row_count, 10);
    assert.equal(capped.truncated, true);
  });

  await t.test("writes and statement tricks are refused", async () => {
    for (const sql of [
      "delete from urls where false",
      "update countries set name = name where false",
      "select 1) q; delete from urls where false; select * from (select 1",
      "with x as (delete from urls where false returning 1) select * from x",
      "select set_config('transaction_read_only', 'off', false)",
      "select nextval('urls_id_seq')",
    ]) {
      assert.equal((await call("query", { sql })).isError, true, sql);
    }
  });
});

test("accounts that are not admins cannot sign in", { skip }, async () => {
  const client = await register();
  const { res } = await signIn(
    client.client_id,
    `nobody-${Date.now()}@example.com`,
  );
  assert.equal(res.status, 403);
});

test(
  "without a limited database user only Super Admins get in",
  { skip: skip || !!process.env.DB_LIMITED_USER },
  async (t) => {
    if (!otherAdmin)
      return t.skip("no active non-Super-Admin in this database");
    const client = await register();
    const { res } = await signIn(client.client_id, otherAdmin);
    assert.equal(res.status, 403);
  },
);

test(
  "other admin roles read through the limited user",
  { skip: skip || !process.env.DB_LIMITED_USER },
  async (t) => {
    if (!otherAdmin)
      return t.skip("no active non-Super-Admin in this database");
    const call = caller(await accessTokenFor(otherAdmin));

    const tables: { table: string }[] = JSON.parse(
      (await call("list_tables")).content[0].text,
    );
    const names = tables.map((x) => x.table);
    assert.ok(names.includes("profiles"));
    for (const hidden of [
      "ruang_curhats",
      "admin_users",
      "member_audit_logs",
    ]) {
      assert.ok(!names.includes(hidden), hidden);
      assert.equal(
        (await call("describe_table", { table: hidden })).isError,
        true,
        hidden,
      );
    }
    const users = JSON.parse(
      (await call("describe_table", { table: "public_users" })).content[0].text,
    );
    assert.ok(
      !users.columns.some((c: { name: string }) => c.name === "password"),
    );

    assert.equal(
      (await call("query", { sql: "select count(*) from profiles" })).isError,
      undefined,
    );
    for (const sql of [
      "select count(*) from ruang_curhats",
      "select email from admin_users",
      "select password from public_users",
      "select * from public_users",
      // Each way back to a stronger role must fail.
      "select set_config('role', session_user, true), query_to_xml('select count(*) from ruang_curhats', true, false, '')",
      "select set_config('session_authorization', 'postgres', true)",
      "select query_to_xml('select count(*) from ruang_curhats', true, false, '')",
    ]) {
      assert.equal((await call("query", { sql })).isError, true, sql);
    }
  },
);

test(
  "redirects to unknown hosts are refused at registration",
  { skip },
  async () => {
    const res = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://evil.example/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(res.status, 400);
  },
);
