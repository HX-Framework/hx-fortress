// One memory budget for the work that holds a session's transcript text in memory:
// a whole-transcript rebuild, a repair, a count of a transcript's records, a read
// of a session's events, a title read, an inline commit's chunk and the compose
// dedupe guard's staged chunk.
//
// Each of those paths had a bound of its own, or none. Rebuilds ran one at a time
// (reindex-concurrency.ts), the reconciler ran one pass at a time, and inline
// commits and event reads ran as many at once as arrived. Nothing bounded their
// SUM, and the sum is what the kernel counts. Measured with Bun 1.3.14 on a real
// 127 MiB transcript: reading it whole, decoding it and parsing it once held 7.3
// times its size (962 MiB); parsing it a second time while the first parse was
// still held, which a rebuild and a repair do, held 10.9 times (1,413 MiB). Two
// such rebuilds beside a few large inline commits pass 4 GiB,
// and in a container with a 4 GiB limit the kernel then kills the daemon with
// SIGKILL (exit 137), which drops every request in flight with it.
//
// The budget is counted in bytes of memory. Work asks for its transcript's bytes
// times the factor its kind measured (`transcriptMemoryFor`) before it reads or
// parses, and gives them back when it is done. While the budget is spent, work
// waits, first come first served. Work bigger than the whole budget runs alone:
// it waits until nothing else holds any of the budget, so it is never refused for
// its size and never waits forever. What keeps one piece of work from being too
// big for the machine on its own is the read caps in limits.ts, as before.

import { readFileSync } from "node:fs";
import { totalmem } from "node:os";

import type { ScopedLogger } from "../../../host/types";

/** How many bytes of memory one byte of transcript holds at the peak of each kind
 *  of work. Measured with Bun 1.3.14 on 32, 64 and 127 MiB slices of a real
 *  Claude Code transcript, each rounded up:
 *
 *  - `parse`: read whole, decoded and parsed once (a count of records, a read of
 *    a session's events, a title read, an inline commit). Measured 7.2 to 7.3
 *    times.
 *  - `rebuild`: read whole, decoded and parsed twice while the first parse is
 *    still held (a rebuild, a repair). Measured 10.9 to 11.7 times. */
export const MEMORY_PER_TRANSCRIPT_BYTE = {
  parse: 8,
  rebuild: 12,
} as const;

export type TranscriptWork = keyof typeof MEMORY_PER_TRANSCRIPT_BYTE;

/** The memory, in bytes, that work of `kind` on `transcriptBytes` of transcript
 *  asks the budget for. */
export function transcriptMemoryFor(kind: TranscriptWork, transcriptBytes: number): number {
  const bytes = Number.isFinite(transcriptBytes) && transcriptBytes > 0 ? transcriptBytes : 0;
  const factor = kind === "rebuild" ? MEMORY_PER_TRANSCRIPT_BYTE.rebuild : MEMORY_PER_TRANSCRIPT_BYTE.parse;
  return Math.ceil(bytes * factor);
}

/** Thrown to a caller that stopped waiting (its signal aborted) before the budget
 *  had room for it. Nothing was held, and nothing ran. */
export class TranscriptMemoryWaitAbandonedError extends Error {
  constructor() {
    super("transcript_memory_wait_abandoned");
  }
}

export interface ByteBudget {
  /** Wait until the budget has room for `bytes`, hold them, and resolve to the
   *  function that gives them back (calling it again does nothing). Rejects with
   *  TranscriptMemoryWaitAbandonedError when `signal` aborts first. */
  acquire(bytes: number, options?: { signal?: AbortSignal }): Promise<() => void>;
  /** Bytes held right now. More than `capacity` only while work bigger than the
   *  whole budget runs alone. */
  used(): number;
  /** Requests waiting right now. */
  waiting(): number;
  readonly capacity: number;
}

interface Waiter {
  bytes: number;
  grant: () => void;
}

/** A byte-weighted budget, first come first served. A request is granted when the
 *  bytes held plus its own fit in `capacity`, or when nothing is held at all (so a
 *  request bigger than the budget runs alone). A request never overtakes an
 *  earlier one, so a large request at the head of the queue is never starved by a
 *  stream of small ones behind it. */
export function createByteBudget(capacity: number): ByteBudget {
  const cap = Number.isFinite(capacity) && capacity >= 1 ? Math.trunc(capacity) : 1;
  let used = 0;
  const queue: Waiter[] = [];

  const fits = (bytes: number): boolean => used === 0 || used + bytes <= cap;

  const drain = (): void => {
    while (queue.length > 0 && fits(queue[0].bytes)) {
      const next = queue.shift();
      next?.grant();
    }
  };

  const hold = (bytes: number): (() => void) => {
    used += bytes;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      used -= bytes;
      drain();
    };
  };

  return {
    capacity: cap,
    used: () => used,
    waiting: () => queue.length,
    acquire(bytes, options = {}) {
      const asked = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
      const { signal } = options;
      if (signal?.aborted) return Promise.reject(new TranscriptMemoryWaitAbandonedError());
      if (queue.length === 0 && fits(asked)) return Promise.resolve(hold(asked));
      return new Promise<() => void>((resolve, reject) => {
        const waiter: Waiter = {
          bytes: asked,
          grant: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve(hold(asked));
          },
        };
        const onAbort = (): void => {
          const at = queue.indexOf(waiter);
          if (at === -1) return;
          queue.splice(at, 1);
          reject(new TranscriptMemoryWaitAbandonedError());
          // The waiter that left may have been the head that held the rest back.
          drain();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(waiter);
      });
    },
  };
}

export interface MemoryLimit {
  bytes: number;
  source: "container memory limit" | "machine memory";
}

/** Which cgroup file holds the container's memory limit: v2's `memory.max`, or
 *  v1's `memory.limit_in_bytes`. */
export type CgroupVersion = "v2" | "v1";

function readCgroupLimit(version: CgroupVersion): string {
  return version === "v2"
    ? readFileSync("/sys/fs/cgroup/memory.max", "utf8")
    : readFileSync("/sys/fs/cgroup/memory/memory.limit_in_bytes", "utf8");
}

/** The memory this process may use: its container's limit when it runs under one
 *  (cgroup v2, then v1), else the machine's memory. A limit at or above the
 *  machine's memory ("max", or v1's huge number for no limit) is no limit. */
export function readMemoryLimit(
  read: (version: CgroupVersion) => string = readCgroupLimit,
  machineBytes: number = totalmem(),
): MemoryLimit {
  for (const version of ["v2", "v1"] as const) {
    let n = Number.NaN;
    try {
      n = Number(read(version).trim());
    } catch {
      // Not in a container, or its memory controller is not visible here.
    }
    if (Number.isFinite(n) && n > 0 && n < machineBytes) return { bytes: n, source: "container memory limit" };
  }
  return { bytes: machineBytes, source: "machine memory" };
}

export interface TranscriptMemoryBudget {
  bytes: number;
  source: "FORTRESS_TRANSCRIPT_MEMORY_BYTES" | "container memory limit" | "machine memory";
  /** The memory limit the default was taken from; null when the variable set it. */
  limitBytes: number | null;
}

/** The budget's size. `FORTRESS_TRANSCRIPT_MEMORY_BYTES` sets it in bytes. By
 *  default it is half the memory this process may use. The other half is the
 *  daemon itself (its pools, caches and runtime), the requests on their way in,
 *  and memory the garbage collector has not given back yet. */
export function transcriptMemoryBudget(
  env: Record<string, string | undefined> = process.env,
  limit: () => MemoryLimit = () => readMemoryLimit(),
): TranscriptMemoryBudget {
  const raw = env.FORTRESS_TRANSCRIPT_MEMORY_BYTES;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) {
      return { bytes: Math.trunc(n), source: "FORTRESS_TRANSCRIPT_MEMORY_BYTES", limitBytes: null };
    }
  }
  const memory = limit();
  return { bytes: Math.max(1, Math.floor(memory.bytes / 2)), source: memory.source, limitBytes: memory.bytes };
}

/** A wait at least this long is logged, so an operator can see the budget at work. */
const LOGGED_WAIT_MS = 1_000;

let budget: ByteBudget | null = null;
let budgetLogger: ScopedLogger | null = null;

function processBudget(): ByteBudget {
  if (budget === null) budget = createByteBudget(transcriptMemoryBudget().bytes);
  return budget;
}

/** Size the process's budget now and log its size, so the log says what this
 *  process allows and where the number came from. Called once at boot; work that
 *  starts before it sizes the budget lazily, the same way. */
export function configureTranscriptMemory(options: { logger?: ScopedLogger } = {}): TranscriptMemoryBudget {
  const size = transcriptMemoryBudget();
  budget ??= createByteBudget(size.bytes);
  budgetLogger = options.logger ?? null;
  budgetLogger?.info("transcript memory budget", {
    budgetBytes: budget.capacity,
    source: size.source,
    limitBytes: size.limitBytes,
  });
  return size;
}

/** Hold `memoryBytes` of the process's budget (`transcriptMemoryFor`) and resolve
 *  to the function that gives them back. For a block that cannot be a closure (a
 *  loop body with `continue`): call the release in a `finally`. */
export async function acquireTranscriptMemory(
  memoryBytes: number,
  options: { signal?: AbortSignal } = {},
): Promise<() => void> {
  const b = processBudget();
  const started = Date.now();
  if (memoryBytes > b.capacity) {
    budgetLogger?.warn("transcript memory: work larger than the budget waits to run alone", {
      askedBytes: memoryBytes,
      budgetBytes: b.capacity,
    });
  }
  const release = await b.acquire(memoryBytes, options);
  const waitedMs = Date.now() - started;
  if (waitedMs >= LOGGED_WAIT_MS) {
    budgetLogger?.info("transcript memory: waited for room", {
      waitedMs,
      askedBytes: memoryBytes,
      heldBytes: b.used(),
      budgetBytes: b.capacity,
      stillWaiting: b.waiting(),
    });
  }
  return release;
}

/** Run `fn` while holding `memoryBytes` of the process's budget. */
export async function withTranscriptMemory<T>(
  memoryBytes: number,
  fn: () => Promise<T>,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  const release = await acquireTranscriptMemory(memoryBytes, options);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Test seam: drop the process's budget so the next use sizes it again. */
export function resetTranscriptMemoryForTests(): void {
  budget = null;
  budgetLogger = null;
}
