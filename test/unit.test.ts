import { test } from "node:test";
import assert from "node:assert/strict";
import { QueryError, wrapQuery } from "../src/db.ts";
import { loadConfig } from "../src/config.ts";
import { Signer } from "../src/tokens.ts";

test("wrapQuery accepts one read statement and adds a row cap", () => {
  assert.equal(
    wrapQuery("select 1;  ", 5),
    "SELECT * FROM (\nselect 1\n) AS mcp_query LIMIT 6",
  );
  for (const sql of [
    "WITH x AS (select 1) select * from x",
    "values (1)",
    "table profiles",
    "-- note\nselect 1",
    "/* a */ select 1",
  ]) {
    assert.doesNotThrow(() => wrapQuery(sql, 1), sql);
  }
  for (const sql of [
    "delete from urls",
    "update x set y = 1",
    "insert into x values (1)",
    "drop table x",
    "set role postgres",
    "copy x to stdout",
    "explain select 1",
  ]) {
    assert.throws(() => wrapQuery(sql, 1), QueryError, sql);
  }
});

test("Signer rejects forged, cross-purpose and expired blobs", () => {
  const signer = new Signer("k".repeat(32));
  const code = signer.sign("code", { a: 1 }, 60);
  assert.equal(signer.verify<{ a: number }>("code", code)?.a, 1);
  assert.equal(signer.verify("access", code), null, "purpose is bound");
  assert.equal(new Signer("x".repeat(32)).verify("code", code), null);
  const [body, mac] = code.split(".");
  const forged = Buffer.from(JSON.stringify({ a: 2 })).toString("base64url");
  assert.equal(signer.verify("code", `${forged}.${mac}`), null);
  assert.equal(signer.verify("code", `${body}.${mac}.x`), null);
  assert.equal(signer.verify("code", signer.sign("code", {}, -1)), null);
});

test("the limited tier needs its own complete database login", () => {
  const env = {
    PUBLIC_URL: "https://mcp.example.com/",
    MCP_SIGNING_KEY: "k".repeat(32),
    GOOGLE_CLIENT_ID: "client",
    DB_HOST: "localhost",
    DB_USER: "owner",
    DB_PASSWORD: "x",
    DB_DATABASE: "kaderisasi",
  };
  const off = loadConfig({
    ...env,
    DB_LIMITED_USER: "",
    DB_LIMITED_PASSWORD: "",
  });
  assert.equal(off.DB_LIMITED_USER, undefined);
  assert.equal(off.PUBLIC_URL, "https://mcp.example.com");
  const on = loadConfig({
    ...env,
    DB_LIMITED_USER: "kaderisasi_mcp_limited",
    DB_LIMITED_PASSWORD: "y",
  });
  assert.equal(on.DB_LIMITED_USER, "kaderisasi_mcp_limited");
  assert.throws(() => loadConfig({ ...env, DB_LIMITED_USER: "limited" }));
  assert.throws(() => loadConfig({ ...env, DB_LIMITED_PASSWORD: "y" }));
  assert.throws(
    () =>
      loadConfig({
        ...env,
        DB_LIMITED_USER: "owner",
        DB_LIMITED_PASSWORD: "x",
      }),
    "the limited tier may not reuse the full tier's login",
  );
});
