import type { ProposalRecord, ProposalScope } from './proposal-outbox';

export interface ProposalOutboxReader {
  list(scope: ProposalScope): Promise<ProposalRecord[]>;
}

/** Replays only unsent proposals, preserving the original UUID and canonical payload. */
export async function flushPendingProposals(
  outbox: ProposalOutboxReader,
  scope: ProposalScope,
  submit: (record: ProposalRecord) => Promise<void>,
): Promise<number> {
  const rows = await outbox.list(scope);
  let attempted = 0;
  for (const row of rows) {
    if (row.state !== 'draft' && row.state !== 'pending_sync') continue;
    await submit(row);
    attempted += 1;
  }
  return attempted;
}

export type ReconnectEventSource = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

/** Runs one initial flush and one coalesced flush on browser reconnect/resume events. */
export class ProposalReconnectSync {
  private started = false;
  private inFlight: Promise<void> | undefined;
  private readonly onReconnect = () => { void this.flushNow().catch(() => undefined); };

  constructor(
    private readonly events: ReconnectEventSource,
    private readonly flushPending: () => Promise<unknown>,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.events.addEventListener('online', this.onReconnect);
    this.events.addEventListener('pageshow', this.onReconnect);
    void this.flushNow().catch(() => undefined);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.events.removeEventListener('online', this.onReconnect);
    this.events.removeEventListener('pageshow', this.onReconnect);
  }

  flushNow(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    let task: Promise<void>;
    task = Promise.resolve()
      .then(() => this.flushPending())
      .then(() => undefined)
      .finally(() => {
        if (this.inFlight === task) this.inFlight = undefined;
      });
    this.inFlight = task;
    return task;
  }
}

/** Only non-retryable client errors should block a proposal; throttling and timeout-like responses remain pending. */
export function isTerminalProposalHttpStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 400 && status < 500 &&
    status !== 408 && status !== 425 && status !== 429;
}
