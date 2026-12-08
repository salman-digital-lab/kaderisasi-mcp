import express from "express";
import type { Express } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { Config } from "./config.ts";
import type { Dbs } from "./db.ts";
import { createMcpServer } from "./mcp.ts";
import {
  AdminDirectory,
  KaderisasiOAuthProvider,
  SCOPE,
  signInRouter,
  type GoogleVerifier,
  type Tier,
} from "./oauth.ts";
import { Signer } from "./tokens.ts";

export function createApp(
  config: Config,
  dbs: Dbs,
  verifyGoogle: GoogleVerifier,
): Express {
  const app = express();
  app.disable("x-powered-by");
  // Coolify's proxy terminates TLS; rate limits key on the client address.
  app.set("trust proxy", 1);

  const provider = new KaderisasiOAuthProvider(
    config,
    new Signer(config.MCP_SIGNING_KEY),
    new AdminDirectory(dbs.full, dbs.limited !== null),
  );
  const issuer = new URL(config.PUBLIC_URL);
  const mcpUrl = new URL("/mcp", issuer);

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: mcpUrl,
      scopesSupported: [SCOPE],
      resourceName: "Kaderisasi (read-only)",
    }),
  );
  app.use(signInRouter(provider, verifyGoogle));

  const auth = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  // Stateless: a fresh server and transport per request.
  app.post("/mcp", auth, express.json({ limit: "1mb" }), async (req, res) => {
    // Anything that is not exactly "full" reads with the limited user.
    const tier: Tier = req.auth?.extra?.tier === "full" ? "full" : "limited";
    const db = tier === "full" ? dbs.full : dbs.limited;
    if (!db) {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Forbidden" },
        id: null,
      });
      return;
    }
    const server = createMcpServer(db, tier);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("mcp request failed", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });
  app.all("/mcp", auth, (_req, res) => {
    res
      .status(405)
      .set("Allow", "POST")
      .json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed" },
        id: null,
      });
  });

  return app;
}
