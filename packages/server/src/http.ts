import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkAuth, hashToken, JOIN_SECRET_NAME, newToken } from './auth.js';
import { createServer, SERVER_VERSION, type AviseContext } from './server.js';

/**
 * The HTTP transport.
 *
 * Extracted from `bin.ts` so that the authenticated path is the one the tests
 * drive. A test that exercises a hand-rolled copy of this routing proves
 * nothing about the server anyone actually runs.
 *
 * Every request passes through `checkAuth` before it can reach a tool. There is
 * no second path: `handleRequest` below is the whole surface.
 */

/** Reads and parses a JSON body. Returns undefined for an empty or invalid one. */
export async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Establishes the join token for this server and returns the plaintext so the
 * caller can print it once.
 *
 * `fixed` comes from `--join-token`. Without it a token is generated. Either
 * way only the sha256 is persisted, so restarting without `--join-token`
 * invalidates the previous one by replacing its hash — rotation by restart.
 */
export function establishJoinToken(ctx: AviseContext, fixed?: string): string {
  const token = fixed !== undefined && fixed.trim() !== '' ? fixed.trim() : newToken();
  ctx.backend.setServerSecretHash(JOIN_SECRET_NAME, hashToken(token));
  return token;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/**
 * Builds the request handler. `node:http`'s `createServer` takes this directly,
 * and so do the tests.
 */
export function createRequestHandler(
  ctx: AviseContext,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const method = req.method ?? 'GET';

      // The body is read before authentication because the claimed agent_id
      // lives in it, and the binding check cannot run without it. Reading a
      // body is not acting on it: nothing below dispatches until checkAuth
      // has returned ok.
      const body = method === 'GET' ? undefined : await readBody(req);

      const auth = checkAuth(
        {
          method,
          path: url.pathname,
          authorization: req.headers.authorization,
          body,
        },
        ctx.backend,
      );

      if (!auth.ok) {
        // 401 is the only status that should prompt a retry with a credential,
        // so it is the only one that advertises the scheme.
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (auth.status === 401) headers['www-authenticate'] = 'Bearer realm="avise"';
        res.writeHead(auth.status, headers);
        res.end(JSON.stringify({ error: auth.error, hint: auth.hint }));
        return;
      }

      // Health, now that it is known to be allowed. Liveness and version only:
      // it is the one unauthenticated route, so it must never read the ledger.
      if (url.pathname === '/health' || url.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, version: SERVER_VERSION, ledger: ctx.paths.dbPath });
        return;
      }

      if (url.pathname !== '/mcp') {
        sendJson(res, 404, { error: 'not found; the MCP endpoint is POST /mcp' });
        return;
      }

      // Stateless: one transport per request, so concurrent agents cannot
      // collide on JSON-RPC request ids.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = createServer(ctx);
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    })().catch((err: unknown) => {
      process.stderr.write(`avise: http request failed: ${String(err)}\n`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal error' });
      } else {
        res.end();
      }
    });
  };
}
