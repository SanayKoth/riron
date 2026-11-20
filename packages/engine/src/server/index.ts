import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { normalizeHookEvent } from './events.js';
import type { HookEvent } from './events.js';

export { normalizeHookEvent } from './events.js';
export type { HookEvent, HookEventKind } from './events.js';

/** Largest request body accepted, in bytes. The forwarder uses the same cap. */
export const MAX_BODY_BYTES = 1024 * 1024;
export const HOOK_PATH = '/hooks/claude';
export const TOKEN_HEADER = 'x-riron-token';
export const LISTEN_HOST = '127.0.0.1';

export interface HookServerOptions {
  /** The shared secret clients must send in `X-Riron-Token`. */
  token: string;
  /** Called (after the 204 has been sent) with each valid, normalized event. */
  onEvent: (event: HookEvent) => void | Promise<void>;
  /** Called when processing an event throws or rejects. The server keeps running. */
  onError?: (error: unknown) => void;
}

export interface HookServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  address(): AddressInfo;
  close(): Promise<void>;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Constant-time comparison; hashing first means the lengths are not leaked either. */
function tokenMatches(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  return timingSafeEqual(sha256(given), sha256(expected));
}

function reply(res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  res.writeHead(status, status === 204 ? headers : { 'Content-Length': '0', ...headers });
  res.end();
}

/** How long an over-limit upload may keep sending (discarded unread) while the 413 is delivered. */
const OVERSIZE_GRACE_MS = 1000;

function rejectTooLarge(req: IncomingMessage, res: ServerResponse): void {
  if (res.headersSent) return;
  reply(res, 413);
  // Nothing more is buffered. Whatever the client still sends is discarded for a short grace
  // period so it can read the 413 (closing at once can reset the connection and lose it),
  // then the connection is cut.
  req.resume();
  setTimeout(() => req.destroy(), OVERSIZE_GRACE_MS).unref();
}

export async function startHookServer(
  options: HookServerOptions,
  listen: { port?: number } = {},
): Promise<HookServer> {
  const { token, onEvent, onError } = options;

  const dispatch = (event: HookEvent): void => {
    setImmediate(() => {
      const fail = (error: unknown): void => {
        try {
          onError?.(error);
        } catch {
          /* a failing error handler must not take the server down */
        }
      };
      try {
        Promise.resolve(onEvent(event)).catch(fail);
      } catch (error) {
        fail(error);
      }
    });
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      reply(res, 404);
      return;
    }
    if (pathname !== HOOK_PATH) {
      reply(res, 404);
      return;
    }
    if (req.method !== 'POST') {
      reply(res, 405, { Allow: 'POST' });
      return;
    }
    if (req.headers.origin !== undefined) {
      reply(res, 403);
      return;
    }
    if (!tokenMatches(req.headers[TOKEN_HEADER] as string | undefined, token)) {
      reply(res, 401);
      return;
    }

    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) {
      rejectTooLarge(req, res);
      return;
    }

    const chunks: Buffer[] = [];
    let received = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      received += chunk.length;
      if (received > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        rejectTooLarge(req, res);
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      /* client went away mid-request: nothing to answer */
    });
    req.on('end', () => {
      if (tooLarge) return;
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reply(res, 400);
        return;
      }
      const event = normalizeHookEvent(payload);
      if (event === null) {
        reply(res, 400);
        return;
      }
      reply(res, 204);
      dispatch(event);
    });
  };

  const server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: LISTEN_HOST, port: listen.port ?? 0 }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  // After startup, socket-level errors must not crash the process.
  server.on('error', (error) => onError?.(error));

  const bound = server.address() as AddressInfo;
  return {
    server,
    host: LISTEN_HOST,
    port: bound.port,
    address: () => server.address() as AddressInfo,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
