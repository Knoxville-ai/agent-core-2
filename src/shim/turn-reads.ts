import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Reads shared by everything that prepares one chat turn.
 *
 * Getting a turn ready asks the platform the same things more than once: the
 * conversation (to authorize the caller, then again for the session policy)
 * and whether the sender is an org member (to authorize, to note who drives
 * the session, and once more when the policy classifies it). In scoped data
 * mode each ask is a round trip to the console, which turn timings measured at
 * about a quarter of a second, so the repeats delayed every first token.
 *
 * While a turn is being prepared, MessagingDB answers these reads from here:
 * the first ask goes to the platform and every later one in the same turn gets
 * the same answer. The cache closes when the turn calls the model (`close`),
 * so nothing read during the reply itself, which can run for minutes, is
 * answered from a stale copy. A failed read is not kept.
 */
export class TurnReads {
  private open = true;
  private readonly reads = new Map<string, Promise<unknown>>();

  /** `read()`'s answer for `key`, shared within the turn while the cache is open. */
  memo<T>(key: string, read: () => Promise<T>): Promise<T> {
    if (!this.open) return read();
    const hit = this.reads.get(key);
    if (hit) return hit as Promise<T>;
    const pending = read();
    this.reads.set(key, pending);
    pending.catch(() => {
      if (this.reads.get(key) === pending) this.reads.delete(key);
    });
    return pending;
  }

  /** Stop sharing: every later read goes to the platform. */
  close(): void {
    this.open = false;
    this.reads.clear();
  }
}

const turnReads = new AsyncLocalStorage<TurnReads>();

/** Run `fn` with `reads` as the turn's shared reads. */
export function runWithTurnReads<T>(reads: TurnReads, fn: () => Promise<T>): Promise<T> {
  return turnReads.run(reads, fn);
}

/** `read()`, shared with the rest of the turn being prepared, if there is one. */
export function turnRead<T>(key: string, read: () => Promise<T>): Promise<T> {
  const reads = turnReads.getStore();
  return reads ? reads.memo(key, read) : read();
}
