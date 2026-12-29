export interface TrackedSandbox {
  cleanup(): Promise<void>;
}

export interface InFlightCursor {
  persist(): Promise<void>;
}

/** Sandboxes created by this process. Shutdown calls `cleanup` on each. */
export class SandboxTracker {
  private readonly items = new Set<TrackedSandbox>();

  track(sandbox: TrackedSandbox): () => void {
    this.items.add(sandbox);
    return () => {
      this.items.delete(sandbox);
    };
  }

  snapshot(): TrackedSandbox[] {
    return [...this.items];
  }
}

/** Verification steps currently between persists. Shutdown asks each to save. */
export class CursorDrain {
  private readonly inflight = new Set<InFlightCursor>();

  track(work: InFlightCursor): () => void {
    this.inflight.add(work);
    return () => {
      this.inflight.delete(work);
    };
  }

  async persistAll(): Promise<void> {
    await Promise.all([...this.inflight].map((work) => work.persist()));
  }
}

export const sandboxTracker = new SandboxTracker();
export const cursorDrain = new CursorDrain();
