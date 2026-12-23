// Only messages constructed here may reach the log. Fetch errors can include header values.
export class SchedulerError extends Error {}

export function failureReason(error: unknown): string {
  return error instanceof SchedulerError ? error.message : 'Could not reach the scheduler';
}

export type SchedulerAction = 'quiet' | 'wake' | 'public' | 'private';

export interface ModeState {
  quiet: boolean;
  public: boolean;
}

/**
 * Thin HTTP client for the e-note-ion webhook API.
 *
 *  - setAction() → POST /webhook/scheduler  (scheduler credential)
 *  - getModes()  → GET  /state              (state credential)
 *
 * Uses the global fetch. All requests are bounded by a timeout so a
 * slow/unreachable board can never stall the platform.
 */
export class ENotEionClient {
  constructor(
    private readonly baseUrl: string,
    private readonly schedulerSecret: string,
    private readonly stateSecret: string,
    private readonly timeoutMs = 5000,
  ) {}

  async setAction(action: SchedulerAction): Promise<void> {
    await this.request('POST', '/webhook/scheduler', this.schedulerSecret, { action });
  }

  async getModes(): Promise<ModeState | null> {
    // /state returns JSON; the scheduler webhook (setAction) returns a plain
    // text body ("Discarded"/"Enqueued"), so only this path parses JSON.
    const text = await this.request('GET', '/state', this.stateSecret);
    try {
      const data = JSON.parse(text) as { modes?: { quiet?: unknown; public?: unknown } };
      if (typeof data?.modes?.quiet === 'boolean' && typeof data.modes.public === 'boolean') {
        return { quiet: data.modes.quiet, public: data.modes.public };
      }
    } catch {
      // Ignore a malformed/non-JSON body — treat as "unknown state".
    }
    return null;
  }

  private async request(
    method: string,
    path: string,
    secret: string,
    body?: unknown,
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {};
      if (/[\r\n]/.test(secret)) {
        throw new SchedulerError('The configured secret contains a line break');
      }
      if (secret) {
        headers['X-Webhook-Secret'] = secret;
      }
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new SchedulerError(`HTTP ${res.status}`);
      }
      return await res.text();
    } catch (error) {
      if (controller.signal.aborted) throw new SchedulerError('Request timed out');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
