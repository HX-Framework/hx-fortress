// The transcript memory budget bounds the SUM of the memory that work holding a
// transcript in memory takes at once: rebuilds, repairs, counts, event reads,
// title reads, inline commits and the compose guard. What matters: it never
// grants past its capacity (except to one piece of work bigger than all of it,
// which then runs alone), it never lets a later request overtake an earlier one,
// a waiter that gives up leaves the queue, and a release is never lost.
import { afterEach, describe, expect, it } from "bun:test";
import {
  acquireTranscriptMemory,
  createByteBudget,
  MEMORY_PER_TRANSCRIPT_BYTE,
  readMemoryLimit,
  resetTranscriptMemoryForTests,
  TranscriptMemoryWaitAbandonedError,
  transcriptMemoryBudget,
  transcriptMemoryFor,
  withTranscriptMemory,
} from "./transcript-memory.js";

/** Let every queued microtask and timer of zero delay run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** True once `p` has settled, without waiting for it. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await settle();
  return done;
}

describe("createByteBudget", () => {
  it("grants while the held bytes fit, and a release admits the next waiter", async () => {
    const budget = createByteBudget(100);
    const a = await budget.acquire(60);
    const b = await budget.acquire(40);
    expect(budget.used()).toBe(100);
    const c = budget.acquire(10);
    expect(await settled(c)).toBe(false);
    expect(budget.waiting()).toBe(1);
    a();
    const releaseC = await c;
    expect(budget.used()).toBe(50);
    b();
    releaseC();
    expect(budget.used()).toBe(0);
  });

  it("never lets a later request overtake an earlier one, however small", async () => {
    const budget = createByteBudget(100);
    const first = await budget.acquire(90);
    const big = budget.acquire(50); // waits: 90 + 50 > 100
    const small = budget.acquire(5); // would fit (95), but must not jump the queue
    expect(await settled(big)).toBe(false);
    expect(await settled(small)).toBe(false);
    first();
    await big;
    await small;
    expect(budget.used()).toBe(55);
  });

  it("runs a request bigger than the whole budget alone, and nothing beside it", async () => {
    const budget = createByteBudget(100);
    const held = await budget.acquire(30);
    const huge = budget.acquire(500);
    expect(await settled(huge)).toBe(false);
    held();
    const releaseHuge = await huge; // nothing else held: it runs
    expect(budget.used()).toBe(500);
    const after = budget.acquire(1);
    expect(await settled(after)).toBe(false); // nothing runs beside it
    releaseHuge();
    await after;
    expect(budget.used()).toBe(1);
  });

  it("grants a request bigger than the budget at once when nothing is held", async () => {
    const budget = createByteBudget(10);
    const release = await budget.acquire(1_000);
    expect(budget.used()).toBe(1_000);
    release();
    expect(budget.used()).toBe(0);
  });

  it("removes a waiter whose signal aborts, and lets the ones behind it move", async () => {
    const budget = createByteBudget(100);
    const held = await budget.acquire(70);
    const gaveUp = new AbortController();
    const head = budget.acquire(50, { signal: gaveUp.signal }); // blocks the queue
    const behind = budget.acquire(20); // fits, but waits behind the head
    expect(await settled(behind)).toBe(false);
    gaveUp.abort();
    await expect(head).rejects.toBeInstanceOf(TranscriptMemoryWaitAbandonedError);
    await behind; // the head left, and 70 + 20 fits
    expect(budget.used()).toBe(90);
    expect(budget.waiting()).toBe(0);
    held();
  });

  it("rejects at once on a signal that has already aborted, holding nothing", async () => {
    const budget = createByteBudget(100);
    const gaveUp = new AbortController();
    gaveUp.abort();
    await expect(budget.acquire(1, { signal: gaveUp.signal })).rejects.toBeInstanceOf(
      TranscriptMemoryWaitAbandonedError,
    );
    expect(budget.used()).toBe(0);
  });

  it("an abort after the grant changes nothing: the bytes stay held until released", async () => {
    const budget = createByteBudget(100);
    const gaveUp = new AbortController();
    const release = await budget.acquire(40, { signal: gaveUp.signal });
    gaveUp.abort();
    expect(budget.used()).toBe(40);
    release();
    expect(budget.used()).toBe(0);
  });

  it("gives bytes back once, however often a release is called", async () => {
    const budget = createByteBudget(100);
    const a = await budget.acquire(30);
    const b = await budget.acquire(30);
    a();
    a();
    expect(budget.used()).toBe(30);
    b();
    expect(budget.used()).toBe(0);
  });

  it("treats a zero, negative or non-finite request as nothing, and a bad capacity as 1", async () => {
    const budget = createByteBudget(Number.NaN);
    expect(budget.capacity).toBe(1);
    const release = await budget.acquire(-5);
    expect(budget.used()).toBe(0);
    release();
    const nan = await budget.acquire(Number.NaN);
    expect(budget.used()).toBe(0);
    nan();
  });
});

describe("transcriptMemoryFor", () => {
  it("weighs a parse at 8 and a rebuild at 12 times the transcript, as measured", () => {
    expect(MEMORY_PER_TRANSCRIPT_BYTE).toEqual({ parse: 8, rebuild: 12 });
    expect(transcriptMemoryFor("parse", 1_000)).toBe(8_000);
    expect(transcriptMemoryFor("rebuild", 128 * 1024 * 1024)).toBe(12 * 128 * 1024 * 1024);
  });

  it("weighs an unknown or empty size as nothing", () => {
    expect(transcriptMemoryFor("rebuild", 0)).toBe(0);
    expect(transcriptMemoryFor("parse", -1)).toBe(0);
    expect(transcriptMemoryFor("parse", Number.NaN)).toBe(0);
  });
});

describe("readMemoryLimit", () => {
  const GiB = 1024 ** 3;

  it("takes a container's cgroup v2 limit when it is below the machine's memory", () => {
    const limit = readMemoryLimit((v) => (v === "v2" ? `${4 * GiB}\n` : ""), 16 * GiB);
    expect(limit).toEqual({ bytes: 4 * GiB, source: "container memory limit" });
  });

  it("reads cgroup v1 when v2 says there is no limit", () => {
    const limit = readMemoryLimit((v) => (v === "v2" ? "max\n" : `${2 * GiB}\n`), 16 * GiB);
    expect(limit).toEqual({ bytes: 2 * GiB, source: "container memory limit" });
  });

  it("takes the machine's memory when neither file holds a real limit", () => {
    // cgroup v1 writes a huge number for "no limit"
    const limit = readMemoryLimit((v) => (v === "v2" ? "max" : "9223372036854771712"), 16 * GiB);
    expect(limit).toEqual({ bytes: 16 * GiB, source: "machine memory" });
  });

  it("takes the machine's memory outside a container, where the files do not exist", () => {
    const limit = readMemoryLimit(() => {
      throw new Error("ENOENT");
    }, 8 * GiB);
    expect(limit).toEqual({ bytes: 8 * GiB, source: "machine memory" });
  });
});

describe("transcriptMemoryBudget", () => {
  const limit = () => ({ bytes: 4_000, source: "container memory limit" as const });

  it("is half the memory limit by default", () => {
    expect(transcriptMemoryBudget({}, limit)).toEqual({
      bytes: 2_000,
      source: "container memory limit",
      limitBytes: 4_000,
    });
  });

  it("is FORTRESS_TRANSCRIPT_MEMORY_BYTES when that holds a positive number", () => {
    expect(transcriptMemoryBudget({ FORTRESS_TRANSCRIPT_MEMORY_BYTES: "1234.9" }, limit)).toEqual({
      bytes: 1234,
      source: "FORTRESS_TRANSCRIPT_MEMORY_BYTES",
      limitBytes: null,
    });
  });

  it("ignores a blank, zero or non-numeric FORTRESS_TRANSCRIPT_MEMORY_BYTES", () => {
    for (const bad of ["", "  ", "0", "-5", "lots"]) {
      expect(transcriptMemoryBudget({ FORTRESS_TRANSCRIPT_MEMORY_BYTES: bad }, limit).bytes).toBe(2_000);
    }
  });
});

describe("the process budget", () => {
  afterEach(() => {
    delete process.env.FORTRESS_TRANSCRIPT_MEMORY_BYTES;
    resetTranscriptMemoryForTests();
  });

  it("gives the memory back when the work throws", async () => {
    process.env.FORTRESS_TRANSCRIPT_MEMORY_BYTES = "100";
    resetTranscriptMemoryForTests();
    await expect(
      withTranscriptMemory(100, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    // If the throw had kept the 100 bytes, this would wait for ever.
    const release = await acquireTranscriptMemory(100, { signal: AbortSignal.timeout(1_000) });
    release();
  });

  it("is shared: work holding all of it makes the next request wait", async () => {
    process.env.FORTRESS_TRANSCRIPT_MEMORY_BYTES = "100";
    resetTranscriptMemoryForTests();
    const release = await acquireTranscriptMemory(100);
    const next = acquireTranscriptMemory(1);
    expect(await settled(next)).toBe(false);
    release();
    (await next)();
  });
});
