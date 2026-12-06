#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import { parseArgs } from 'node:util';
import { createContext, createServer, SERVER_VERSION } from './server.js';

const USAGE = `avise-server — the avise MCP server

Usage:
  avise-server [--db <path>]            run over stdio (default; this is what agents use)
  avise-server --http [--port 7391]     run over HTTP, for team mode
  avise-server --help

Options:
  --db <path>    ledger database. Default: $AVISE_DB, else <git-root>/.avise/ledger.db
  --http         serve over HTTP instead of stdio
  --port <n>     HTTP port (default 7391)
  --host <addr>  HTTP bind address (default 127.0.0.1)
`;

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    http: { type: 'boolean', default: false },
    port: { type: 'string', default: '7391' },
    host: { type: 'string', default: '127.0.0.1' },
    help: { type: 'boolean', short: 'h', default: false },
    version: { type: 'boolean', short: 'v', default: false },
  },
  allowPositionals: false,
});

if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (values.version) {
  process.stdout.write(`${SERVER_VERSION}\n`);
  process.exit(0);
}

const ctx = createContext(values.db !== undefined ? { db: values.db } : {});

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

async function runHttp(): Promise<void> {
  const port = Number(values.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    process.stderr.write(`avise: --port must be a valid port number, got "${values.port}"\n`);
    process.exit(2);
  }

  const http = createHttpServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ ok: true, version: SERVER_VERSION, ledger: ctx.paths.dbPath }),
        );
        return;
      }

      if (url.pathname !== '/mcp') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found; the MCP endpoint is POST /mcp' }));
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
      await transport.handleRequest(req, res, await readBody(req));
    })().catch((err: unknown) => {
      process.stderr.write(`avise: http request failed: ${String(err)}\n`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolveListen) => {
    http.listen(port, values.host, () => resolveListen());
  });
  process.stderr.write(
    `avise: listening on http://${values.host}:${port}/mcp (ledger: ${ctx.paths.dbPath})\n`,
  );

  const shutdown = (): void => {
    http.close(() => {
      ctx.backend.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function runStdio(): Promise<void> {
  const server = createServer(ctx);
  await server.connect(new StdioServerTransport());
  // stdout belongs to the protocol; diagnostics go to stderr only.
  process.stderr.write(`avise: ready over stdio (ledger: ${ctx.paths.dbPath})\n`);

  const shutdown = (): void => {
    void server.close().finally(() => {
      ctx.backend.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

try {
  await (values.http ? runHttp() : runStdio());
} catch (err) {
  process.stderr.write(`avise: failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
