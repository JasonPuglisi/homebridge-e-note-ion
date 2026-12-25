import { createServer, type IncomingMessage, Server, type ServerResponse } from 'node:http';

import type { Logging } from 'homebridge';

export type ModeCharacteristic = 'quiet' | 'public';

/** Secret checks allowed at once, counting the one running. e-note-ion rarely sends more than two. */
const MAX_CHECKS = 4;

/**
 * Optional HTTP receiver for instant push updates from e-note-ion.
 *
 * e-note-ion's `[homebridge].url` points here; on a quiet/public transition it
 * POSTs `{"characteristic": "quiet"|"public", "value": true|false}`. Updates are
 * applied immediately, avoiding poll latency. Each request is authenticated by
 * `verify()` against the X-Webhook-Secret header.
 */
export class PushServer {
  private server?: Server;
  private checks: Promise<unknown> = Promise.resolve();
  private pendingChecks = 0;

  constructor(
    private readonly port: number,
    private readonly verify: (provided: string) => Promise<boolean>,
    private readonly log: Logging,
    private readonly onUpdate: (characteristic: ModeCharacteristic, value: boolean) => void,
  ) {}

  start(): void {
    this.server = createServer((req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405).end('Method Not Allowed');
        return;
      }
      const provided = req.headers['x-webhook-secret'];
      if (typeof provided !== 'string' || !provided) {
        res.writeHead(401).end('Unauthorized');
        return;
      }
      if (this.pendingChecks >= MAX_CHECKS) {
        res.writeHead(429).end('Too Many Requests');
        return;
      }
      void this.checkSecret(provided).then((ok) => {
        if (ok) {
          this.receive(req, res);
        } else {
          res.writeHead(401).end('Unauthorized');
        }
      });
    });
    this.server.on('error', (e) => this.log.error(`Push server error: ${e.message}`));
    try {
      this.server.listen(this.port, () => this.log.info(`Push server listening on port ${this.port}`));
    } catch (e) {
      // listen() throws synchronously for an invalid port; log instead of crashing Homebridge.
      this.log.error(`Push server could not start: ${(e as Error).message}`);
    }
  }

  /** Check secrets one at a time, so updates are applied in the order they arrived. */
  private checkSecret(provided: string): Promise<boolean> {
    this.pendingChecks++;
    const check = this.checks
      .then(() => this.verify(provided))
      .catch(() => false)
      .finally(() => this.pendingChecks--);
    this.checks = check;
    return check;
  }

  /** Read an authenticated request and apply its update. */
  private receive(req: IncomingMessage, res: ServerResponse): void {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 4096) {
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        const data = JSON.parse(body) as { characteristic?: unknown; value?: unknown };
        if (data.characteristic === 'quiet' || data.characteristic === 'public') {
          this.onUpdate(data.characteristic, Boolean(data.value));
        }
        res.writeHead(200).end('OK');
      } catch {
        res.writeHead(400).end('Bad Request');
      }
    });
  }

  stop(): void {
    this.server?.close();
  }
}
