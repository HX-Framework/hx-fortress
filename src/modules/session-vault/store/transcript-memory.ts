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
//
// The shares are estimates, and the kernel counts the memory the process really
// uses. A host with a 4 GiB limit and one CPU was killed (exit 137) 11 times in
// seven hours while this budget held no more than its 2 GiB. What fell between
// the two: memory that finished work gave back to the budget but not yet to the
// system (under load the process kept 2.0 to 2.5 GiB with almost nothing held,
// and new work started on top of it); the guarantor's tail-first repair, which
// held 17.6 times its transcript while asking for 12 (now `repair`); and work on
// its way in, which asks for nothing until it parses. Reproduced on Linux with
// that host's limits, Bun 1.3.14, real transcripts and a real Postgres, under
// rebuilds, repairs and inline commits at once: the memory the kernel could not
// take back peaked at 3.6 GiB of the 4. So the budget now also:
//
//   - looks at the memory the process really uses (`MemoryGauge`) before it lets
//     work start, and holds the queue while that memory plus the work's share
//     would pass MEMORY_ROOM_FRACTION of the memory limit, collecting garbage
//     first. Work that would run alone starts after the collection whatever the
//     reading, as before, and the log says so;
//   - collects garbage when work that held COLLECT_AFTER_BYTES or more gives its
//     share back, before the next piece of work starts (3 to 24 ms after a
//     126 MiB rebuild).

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
 *    still held (a rebuild, a repair). Measured 10.9 to 11.7 times.
 *  - `repair`: the reconciler's repair of a stale session that first tries to
 *    append the missing tail: the whole text, its parse, a copy of its bytes, a
 *    parse of the prefix and of the tail, the tail's commit and then, when the
 *    lane does not hold the prefix, the whole rebuild. Measured 17.6 times on a
 *    126 MiB transcript, with a real Postgres. */
export const MEMORY_PER_TRANSCRIPT_BYTE = {
  parse: 8,
  rebuild: 12,
  repair: 18,
} as const;

export type TranscriptWork = keyof typeof MEMORY_PER_TRANSCRIPT_BYTE;

/** The memory, in bytes, that work of `kind` on `transcriptBytes` of transcript
 *  asks the budget for. */
export function transcriptMemoryFor(kind: TranscriptWork, transcriptBytes: number): number {
  const bytes = Number.isFinite(transcriptBytes) && transcriptBytes > 0 ? transcriptBytes : 0;
  const factor =
    kind === "repair"
      ? MEMORY_PER_TRANSCRIPT_BYTE.repair
      : kind === "rebuild"
        ? MEMORY_PER_TRANSCRIPT_BYTE.rebuild
        : MEMORY_PER_TRANSCRIPT_BYTE.parse;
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
  /** Read the memory in use now: collect garbage when it is above the pressure
   *  line (at most once per `minPressureCollectIntervalMs`), and let waiting work
   *  start if there is room. Nothing without a gauge. */
  watchMemory(): void;
  readonly capacity: number;
}

/** Work that held at least this much of the budget leaves about as much garbage
 *  behind it. Its garbage is collected when it gives its share back, before the
 *  next piece of work starts. 64 MiB is a rebuild of a 5.3 MiB transcript or a
 *  parse of an 8 MiB one; an inline commit of an ordinary chunk asks for less. */
export const COLLECT_AFTER_BYTES = 64 * 1024 * 1024;

/** Work starts only while the memory the process uses plus the work's share stay
 *  within this part of the memory limit. The rest covers what the shares do not
 *  count: a share is the peak its kind measured, and work on the way in (requests,
 *  query results) asks for none. */
export const MEMORY_ROOM_FRACTION = 0.85;

/** While the memory in use holds the queue, it is read again this often: memory
 *  can come back with no share given back (a collection, a request finishing). */
const MEMORY_RECHECK_MS = 1_000;

/** The queue collects garbage for itself at most this often, so memory that no
 *  collection can free does not turn into a collection a second. A share given
 *  back always collects (COLLECT_AFTER_BYTES). */
const MIN_COLLECT_INTERVAL_MS = 1_000;

/** Above this part of the memory limit, garbage is collected whether or not any
 *  work asks for memory (`watchMemory`). Memory also grows between grants: under
 *  load on one CPU, a host's heap held 2.5 GiB while the budget held 89 MB, and
 *  one full collection took it back to 0.9 GiB. */
export const MEMORY_PRESSURE_FRACTION = 0.75;

/** `watchMemory` collects at most this often, so memory that no collection can
 *  free costs a collection every few seconds, not more. */
const MIN_PRESSURE_COLLECT_INTERVAL_MS = 5_000;

/** The memory the process really uses, against its limit. */
export interface MemoryGauge {
  /** Bytes in use now, as the kernel counts them against `limitBytes`. */
  inUse(): number;
  /** The memory limit itself. */
  readonly limitBytes: number;
  /** Collect garbage now, synchronously. */
  collect(): void;
}

/** What the budget did with the memory it read. */
export type MemoryEvent =
  | {
      /** The memory in use left no room for the work at the head of the queue,
       *  also after a collection, so the queue waits. Told once per such wait. */
      kind: "waiting for memory";
      askedBytes: number;
      heldBytes: number;
      inUseBytes: number;
      limitBytes: number;
      waiting: number;
    }
  | {
      /** Nothing held any of the budget, so the work started alone although the
       *  memory in use, after a collection, left no room for its share. */
      kind: "started alone over the line";
      askedBytes: number;
      inUseBytes: number;
      limitBytes: number;
    };

export interface ByteBudgetOptions {
  /** The memory the process uses. Without one, the budget counts its own shares
   *  only, and collects nothing. */
  gauge?: MemoryGauge | null;
  collectAfterBytes?: number;
  roomFraction?: number;
  recheckMs?: number;
  minCollectIntervalMs?: number;
  pressureFraction?: number;
  minPressureCollectIntervalMs?: number;
  now?: () => number;
  onMemory?: (event: MemoryEvent) => void;
}

interface Waiter {
  bytes: number;
  grant: () => void;
}

/** A byte-weighted budget, first come first served. A request is granted when the
 *  bytes held plus its own fit in `capacity`, or when nothing is held at all (so a
 *  request bigger than the budget runs alone). A request never overtakes an
 *  earlier one, so a large request at the head of the queue is never starved by a
 *  stream of small ones behind it.
 *
 *  With a `gauge`, a request is granted only while the memory in use plus its
 *  own bytes stay within `roomFraction` of the gauge's limit; when they do not,
 *  the budget collects garbage and reads again, and waits while other work holds
 *  some of the budget. A share of `collectAfterBytes` or more given back collects
 *  garbage before anything else is granted, once the code that gave it back has
 *  run on (the collection runs on a fresh stack, which holds none of the work). */
export function createByteBudget(capacity: number, options: ByteBudgetOptions = {}): ByteBudget {
  const cap = Number.isFinite(capacity) && capacity >= 1 ? Math.trunc(capacity) : 1;
  const gauge = options.gauge ?? null;
  const collectAfter = options.collectAfterBytes ?? COLLECT_AFTER_BYTES;
  const roomFraction = options.roomFraction ?? MEMORY_ROOM_FRACTION;
  const recheckMs = options.recheckMs ?? MEMORY_RECHECK_MS;
  const minCollectGapMs = options.minCollectIntervalMs ?? MIN_COLLECT_INTERVAL_MS;
  const pressureFraction = options.pressureFraction ?? MEMORY_PRESSURE_FRACTION;
  const minPressureGapMs = options.minPressureCollectIntervalMs ?? MIN_PRESSURE_COLLECT_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const onMemory = options.onMemory ?? null;
  let used = 0;
  const queue: Waiter[] = [];
  /** A collection is due before the next grant (a large share was given back). */
  let collectionDue = false;
  let lastCollectAt = Number.NEGATIVE_INFINITY;
  let recheck: ReturnType<typeof setTimeout> | null = null;
  /** The head waits for memory, and that has been told. */
  let toldMemoryWait = false;

  const fitsBudget = (bytes: number): boolean => used === 0 || used + bytes <= cap;

  const collect = (): void => {
    if (gauge === null) return;
    lastCollectAt = now();
    gauge.collect();
  };

  const roomFor = (bytes: number): { room: boolean; inUse: number } => {
    if (gauge === null || bytes === 0) return { room: true, inUse: 0 };
    const inUse = gauge.inUse();
    return { room: inUse + bytes <= gauge.limitBytes * roomFraction, inUse };
  };

  /** May work of `bytes` start now? Collects garbage first when memory is short. */
  const mayStart = (bytes: number): "yes" | "budget" | "memory" => {
    if (!fitsBudget(bytes)) return "budget";
    if (gauge === null) return "yes";
    let reading = roomFor(bytes);
    if (reading.room) return "yes";
    if (now() - lastCollectAt >= minCollectGapMs) {
      collect();
      reading = roomFor(bytes);
      if (reading.room) return "yes";
    }
    if (used === 0) {
      onMemory?.({
        kind: "started alone over the line",
        askedBytes: bytes,
        inUseBytes: reading.inUse,
        limitBytes: gauge.limitBytes,
      });
      return "yes";
    }
    if (!toldMemoryWait) {
      toldMemoryWait = true;
      onMemory?.({
        kind: "waiting for memory",
        askedBytes: bytes,
        heldBytes: used,
        inUseBytes: reading.inUse,
        limitBytes: gauge.limitBytes,
        waiting: Math.max(queue.length, 1),
      });
    }
    return "memory";
  };

  const stopRecheck = (): void => {
    if (recheck !== null) clearTimeout(recheck);
    recheck = null;
  };

  /** Memory comes back without a share being given back, so a head held by
   *  memory is looked at again later. A head held by the budget alone waits for a
   *  release instead. */
  const recheckLater = (): void => {
    if (recheck !== null) return;
    recheck = setTimeout(() => {
      recheck = null;
      drain();
    }, recheckMs);
    (recheck as { unref?: () => void }).unref?.();
  };

  const drain = (): void => {
    if (collectionDue) return;
    while (queue.length > 0) {
      const verdict = mayStart(queue[0].bytes);
      if (verdict !== "yes") {
        if (verdict === "memory") recheckLater();
        return;
      }
      toldMemoryWait = false;
      queue.shift()?.grant();
    }
    stopRecheck();
    toldMemoryWait = false;
  };

  const hold = (bytes: number): (() => void) => {
    used += bytes;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      used -= bytes;
      if (gauge !== null && bytes >= collectAfter) {
        // Collect after the code that gave the share back has run on: its stack
        // may still hold the work's text and parse, and a collection now would
        // keep them. Nothing is granted until the collection has run.
        if (!collectionDue) {
          collectionDue = true;
          setTimeout(() => {
            collectionDue = false;
            collect();
            drain();
          }, 0);
        }
        return;
      }
      drain();
    };
  };

  return {
    capacity: cap,
    used: () => used,
    waiting: () => queue.length,
    watchMemory() {
      if (gauge === null) return;
      const over = gauge.inUse() > gauge.limitBytes * pressureFraction;
      if (over && now() - lastCollectAt >= minPressureGapMs) collect();
      drain();
    },
    acquire(bytes, options = {}) {
      const asked = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
      const { signal } = options;
      if (signal?.aborted) return Promise.reject(new TranscriptMemoryWaitAbandonedError());
      // An empty queue lets a request start at once when it may. A request that
      // finds others waiting, or a collection due, queues behind them.
      const verdict = queue.length === 0 && !collectionDue ? mayStart(asked) : "queue";
      if (verdict === "yes") {
        toldMemoryWait = false;
        return Promise.resolve(hold(asked));
      }
      if (verdict === "memory") recheckLater();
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
          if (at === 0) toldMemoryWait = false;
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
  source: "FORTRESS_MEMORY_LIMIT_BYTES" | "container memory limit" | "machine memory";
}

/** Which cgroup file holds the container's memory limit: v2's `memory.max`, or
 *  v1's `memory.limit_in_bytes`. */
export type CgroupVersion = "v2" | "v1";

function readCgroupLimit(version: CgroupVersion): string {
  return version === "v2"
    ? readFileSync("/sys/fs/cgroup/memory.max", "utf8")
    : readFileSync("/sys/fs/cgroup/memory/memory.limit_in_bytes", "utf8");
}

/** The memory this process may use: `FORTRESS_MEMORY_LIMIT_BYTES` when that holds
 *  a positive number (for a platform whose limit the container cannot see, such
 *  as a virtual machine sized to it), else its container's limit when it runs
 *  under one (cgroup v2, then v1), else the machine's memory. A limit at or above
 *  the machine's memory ("max", or v1's huge number for no limit) is no limit. */
export function readMemoryLimit(
  read: (version: CgroupVersion) => string = readCgroupLimit,
  machineBytes: number = totalmem(),
  env: Record<string, string | undefined> = process.env,
): MemoryLimit {
  const raw = env.FORTRESS_MEMORY_LIMIT_BYTES;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) return { bytes: Math.trunc(n), source: "FORTRESS_MEMORY_LIMIT_BYTES" };
  }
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

/** A container's memory use, as its cgroup reports it: everything charged to it
 *  (`current`), and the file cache the kernel takes back before it kills
 *  anything (`inactiveFile`). */
export interface CgroupUsage {
  current: number;
  inactiveFile: number;
}

function readCgroupUsage(version: CgroupVersion): CgroupUsage {
  if (version === "v2") {
    const current = Number(readFileSync("/sys/fs/cgroup/memory.current", "utf8").trim());
    const line = /^inactive_file (\d+)$/m.exec(readFileSync("/sys/fs/cgroup/memory.stat", "utf8"));
    return { current, inactiveFile: line ? Number(line[1]) : 0 };
  }
  const current = Number(readFileSync("/sys/fs/cgroup/memory/memory.usage_in_bytes", "utf8").trim());
  const line = /^total_inactive_file (\d+)$/m.exec(readFileSync("/sys/fs/cgroup/memory/memory.stat", "utf8"));
  return { current, inactiveFile: line ? Number(line[1]) : 0 };
}

/** The memory in use now, counted the way the kernel counts it against `limit`:
 *  the container's own use less its inactive file cache (the working set, what is
 *  left once the kernel has taken back all it can before it kills). That is
 *  cgroup v2's `memory.current`, which only a container's own cgroup has where
 *  this process reads it (the root of a host's hierarchy has none), or cgroup
 *  v1's, read only when v1 gave the limit itself (v1's root reports the whole
 *  machine). Anywhere else it is this process's resident memory. */
export function readMemoryInUse(
  limit: MemoryLimit,
  read: (version: CgroupVersion) => CgroupUsage = readCgroupUsage,
  rss: () => number = () => process.memoryUsage().rss,
): number {
  const versions: CgroupVersion[] = limit.source === "container memory limit" ? ["v2", "v1"] : ["v2"];
  for (const version of versions) {
    try {
      const usage = read(version);
      if (Number.isFinite(usage.current) && usage.current > 0) {
        const reclaimable = Number.isFinite(usage.inactiveFile) && usage.inactiveFile > 0 ? usage.inactiveFile : 0;
        return Math.max(0, usage.current - reclaimable);
      }
    } catch {
      // This version's files are not here; try the next, then the process.
    }
  }
  return rss();
}

/** Collect garbage now, synchronously: Bun's full collection, or Node's where it
 *  is exposed. Nothing where neither is. */
export function collectGarbage(): void {
  const bun = (globalThis as { Bun?: { gc?: (sync: boolean) => void } }).Bun;
  if (typeof bun?.gc === "function") {
    bun.gc(true);
    return;
  }
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") gc();
}

/** The gauge of this process: its memory limit, the memory in use against it, and
 *  a full garbage collection. */
export function processMemoryGauge(limit: MemoryLimit = readMemoryLimit()): MemoryGauge {
  return {
    limitBytes: limit.bytes,
    inUse: () => readMemoryInUse(limit),
    collect: collectGarbage,
  };
}

export interface TranscriptMemoryBudget {
  bytes: number;
  source: "FORTRESS_TRANSCRIPT_MEMORY_BYTES" | MemoryLimit["source"];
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

/** How often the memory in use is logged, so the log holds it for the minutes
 *  before anything goes wrong. */
const MEMORY_LOG_INTERVAL_MS = 60_000;

/** A "started alone over the line" event is logged at most this often. */
const OVER_LINE_LOG_INTERVAL_MS = 60_000;

/** How often the process's budget reads the memory in use with no work asking
 *  (`ByteBudget.watchMemory`). */
const MEMORY_WATCH_INTERVAL_MS = 2_000;

let budget: ByteBudget | null = null;
let gauge: MemoryGauge | null = null;
let gaugeLimit: MemoryLimit | null = null;
let budgetLogger: ScopedLogger | null = null;
let memoryLog: ReturnType<typeof setInterval> | null = null;
let memoryWatch: ReturnType<typeof setInterval> | null = null;
let overLineLoggedAt = Number.NEGATIVE_INFINITY;

function logMemoryEvent(event: MemoryEvent): void {
  if (event.kind === "waiting for memory") {
    budgetLogger?.warn("transcript memory: the memory in use leaves no room — work waits", {
      askedBytes: event.askedBytes,
      heldBytes: event.heldBytes,
      inUseBytes: event.inUseBytes,
      limitBytes: event.limitBytes,
      waiting: event.waiting,
    });
    return;
  }
  const at = Date.now();
  if (at - overLineLoggedAt < OVER_LINE_LOG_INTERVAL_MS) return;
  overLineLoggedAt = at;
  budgetLogger?.warn("transcript memory: work started alone with the memory in use over the line", {
    askedBytes: event.askedBytes,
    inUseBytes: event.inUseBytes,
    limitBytes: event.limitBytes,
  });
}

function processBudget(): ByteBudget {
  if (budget === null) {
    gaugeLimit = readMemoryLimit();
    gauge = processMemoryGauge(gaugeLimit);
    budget = createByteBudget(transcriptMemoryBudget().bytes, { gauge, onMemory: logMemoryEvent });
  }
  return budget;
}

/** Size the process's budget now and log its size, so the log says what this
 *  process allows and where the number came from. Called once at boot; work that
 *  starts before it sizes the budget lazily, the same way. From then on the
 *  budget reads the memory in use every 2 s (`watchMemory`), and the memory in
 *  use is logged once a minute. */
export function configureTranscriptMemory(options: { logger?: ScopedLogger } = {}): TranscriptMemoryBudget {
  const size = transcriptMemoryBudget();
  budgetLogger = options.logger ?? null;
  const b = processBudget();
  const g = gauge as MemoryGauge;
  budgetLogger?.info("transcript memory budget", {
    budgetBytes: b.capacity,
    source: size.source,
    limitBytes: size.limitBytes,
    memoryLimitBytes: g.limitBytes,
    memoryLimitSource: gaugeLimit?.source ?? null,
    memoryInUseBytes: g.inUse(),
    roomFraction: MEMORY_ROOM_FRACTION,
  });
  if (memoryWatch === null) {
    memoryWatch = setInterval(() => b.watchMemory(), MEMORY_WATCH_INTERVAL_MS);
    (memoryWatch as { unref?: () => void }).unref?.();
  }
  if (memoryLog === null && budgetLogger !== null) {
    memoryLog = setInterval(() => {
      const heap = process.memoryUsage();
      budgetLogger?.info("transcript memory: in use", {
        inUseBytes: g.inUse(),
        rssBytes: heap.rss,
        heapUsedBytes: heap.heapUsed,
        heldBytes: b.used(),
        waiting: b.waiting(),
        limitBytes: g.limitBytes,
      });
    }, MEMORY_LOG_INTERVAL_MS);
    (memoryLog as { unref?: () => void }).unref?.();
  }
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
      inUseBytes: gauge?.inUse() ?? null,
      limitBytes: gauge?.limitBytes ?? null,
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
  gauge = null;
  gaugeLimit = null;
  budgetLogger = null;
  if (memoryLog !== null) clearInterval(memoryLog);
  memoryLog = null;
  if (memoryWatch !== null) clearInterval(memoryWatch);
  memoryWatch = null;
  overLineLoggedAt = Number.NEGATIVE_INFINITY;
}
