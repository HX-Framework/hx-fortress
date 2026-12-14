// The transcript memory budget bounds the SUM of the memory that work holding a
// transcript in memory takes at once: rebuilds, repairs, counts, event reads,
// title reads, inline commits and the compose guard. What matters: it never
// grants past its capacity (except to one piece of work bigger than all of it,
// which then runs alone), it never lets a later request overtake an earlier one,
// a waiter that gives up leaves the queue, and a release is never lost.
import { afterEach, describe, expect, it } from "bun:test";
import {
  acquireTranscriptMemory,
  collectGarbage,
  createByteBudget,
  MEMORY_PER_TRANSCRIPT_BYTE,
  type MemoryEvent,
  type MemoryGauge,
  readMemoryInUse,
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

/** A gauge whose memory in use the test sets, which counts its collections and
 *  can give memory back when it collects. */
function fakeGauge(limitBytes: number, inUse: number, freedByCollect = 0) {
  const state = { inUse, collections: 0 };
  const gauge: MemoryGauge = {
    limitBytes,
    inUse: () => state.inUse,
    collect: () => {
      state.collections += 1;
      state.inUse = Math.max(0, state.inUse - freedByCollect);
    },
  };
  return { gauge, state };
}

describe("createByteBudget with a memory gauge", () => {
  // A line of 850: 0.85 of a limit of 1,000.
  const LIMIT = 1_000;

  it("collects garbage when work that held a large share gives it back, before the next starts", async () => {
    const { gauge, state } = fakeGauge(LIMIT, 100);
    const budget = createByteBudget(100, { gauge, collectAfterBytes: 50 });
    const big = await budget.acquire(60);
    const next = budget.acquire(60); // waits: 60 + 60 > 100
    expect(await settled(next)).toBe(false);
    big();
    // The collection runs after the code that gave the share back, and nothing
    // is granted before it.
    expect(state.collections).toBe(0);
    (await next)();
    expect(state.collections).toBe(1);
  });

  it("a request that arrives while that collection is due waits for it", async () => {
    const { gauge, state } = fakeGauge(LIMIT, 100);
    const budget = createByteBudget(100, { gauge, collectAfterBytes: 50 });
    const big = await budget.acquire(60);
    big();
    const after = budget.acquire(10); // nothing held, but a collection is due
    expect(state.collections).toBe(0);
    (await after)();
    expect(state.collections).toBe(1);
  });

  it("a small share given back collects nothing and admits the next at once", async () => {
    const { gauge, state } = fakeGauge(LIMIT, 100);
    const budget = createByteBudget(100, { gauge, collectAfterBytes: 50 });
    const small = await budget.acquire(40);
    const fill = await budget.acquire(60);
    const next = budget.acquire(40);
    small();
    (await next)();
    fill();
    expect(state.collections).toBe(0);
  });

  it("holds the queue while the memory in use leaves no room, collecting first, and tells it once", async () => {
    const { gauge, state } = fakeGauge(LIMIT, 700);
    const events: MemoryEvent[] = [];
    const budget = createByteBudget(10_000, {
      gauge,
      recheckMs: 5,
      minCollectIntervalMs: 0,
      onMemory: (e) => events.push(e),
    });
    const held = await budget.acquire(100); // 700 + 100 <= 850
    const blocked = budget.acquire(200); // 700 + 200 > 850, and other work holds some
    expect(await settled(blocked)).toBe(false);
    expect(state.collections).toBeGreaterThan(0); // it collected before waiting
    await new Promise((r) => setTimeout(r, 30)); // several rechecks
    expect(await settled(blocked)).toBe(false);
    expect(events).toEqual([
      { kind: "waiting for memory", askedBytes: 200, heldBytes: 100, inUseBytes: 700, limitBytes: LIMIT, waiting: 1 },
    ]);
    // Memory comes back without any share being given back: the recheck sees it.
    state.inUse = 500;
    (await blocked)();
    held();
  });

  it("a collection that frees enough lets the work start at once", async () => {
    const { gauge, state } = fakeGauge(LIMIT, 800, 300);
    const budget = createByteBudget(10_000, { gauge, minCollectIntervalMs: 0 });
    const held = await budget.acquire(10);
    const next = await budget.acquire(200); // 800 + 200 > 850; collect → 500 + 200 fits
    expect(state.collections).toBe(1);
    next();
    held();
  });

  it("collects for the queue at most once per interval", async () => {
    let now = 0;
    const { gauge, state } = fakeGauge(LIMIT, 900);
    const budget = createByteBudget(10_000, { gauge, recheckMs: 2, minCollectIntervalMs: 1_000, now: () => now });
    const held = await budget.acquire(10);
    const blocked = budget.acquire(100);
    await new Promise((r) => setTimeout(r, 20));
    expect(state.collections).toBe(1);
    now = 1_000;
    await new Promise((r) => setTimeout(r, 20));
    expect(state.collections).toBe(2);
    state.inUse = 0;
    (await blocked)();
    held();
  });

  it("lets work start alone after a collection when nothing else holds any, and tells so", async () => {
    const { gauge, state } = fakeGauge(LIMIT, 950);
    const events: MemoryEvent[] = [];
    const budget = createByteBudget(10_000, { gauge, minCollectIntervalMs: 0, onMemory: (e) => events.push(e) });
    const release = await budget.acquire(300);
    expect(state.collections).toBe(1);
    expect(events).toEqual([{ kind: "started alone over the line", askedBytes: 300, inUseBytes: 950, limitBytes: LIMIT }]);
    release();
  });

  it("a waiter that gives up while memory holds the queue leaves it", async () => {
    const { gauge } = fakeGauge(LIMIT, 900);
    const budget = createByteBudget(10_000, { gauge, recheckMs: 5 });
    const held = await budget.acquire(10);
    const gaveUp = new AbortController();
    const blocked = budget.acquire(100, { signal: gaveUp.signal });
    gaveUp.abort();
    await expect(blocked).rejects.toBeInstanceOf(TranscriptMemoryWaitAbandonedError);
    expect(budget.waiting()).toBe(0);
    held();
  });

  it("watching memory collects above the pressure line, at most once per interval", () => {
    let now = 0;
    const { gauge, state } = fakeGauge(LIMIT, 800); // above 0.75 of 1,000
    const budget = createByteBudget(10_000, { gauge, minPressureCollectIntervalMs: 5_000, now: () => now });
    budget.watchMemory();
    expect(state.collections).toBe(1);
    now = 2_000;
    budget.watchMemory();
    expect(state.collections).toBe(1); // too soon
    now = 5_000;
    budget.watchMemory();
    expect(state.collections).toBe(2);
    state.inUse = 700; // under the line: nothing to do
    now = 20_000;
    budget.watchMemory();
    expect(state.collections).toBe(2);
  });

  it("watching memory lets work waiting for memory start once there is room", async () => {
    const { gauge, state } = fakeGauge(LIMIT, 900);
    const budget = createByteBudget(10_000, { gauge, recheckMs: 60_000 }); // no recheck in this test
    const held = await budget.acquire(10);
    const blocked = budget.acquire(100);
    expect(await settled(blocked)).toBe(false);
    state.inUse = 400;
    budget.watchMemory();
    (await blocked)();
    held();
  });

  it("watching memory does nothing without a gauge", () => {
    const budget = createByteBudget(100);
    expect(() => budget.watchMemory()).not.toThrow();
  });

  it("a request of nothing never waits for memory", async () => {
    const { gauge } = fakeGauge(LIMIT, 2_000);
    const budget = createByteBudget(10_000, { gauge });
    const held = await budget.acquire(10);
    (await budget.acquire(0))();
    held();
  });
});

describe("readMemoryInUse", () => {
  const limit = { bytes: 4_000, source: "container memory limit" as const };
  const rss = () => 123;

  it("is a container's cgroup v2 use less its inactive file cache", () => {
    const read = (v: string) => {
      if (v === "v2") return { current: 3_000, inactiveFile: 400 };
      throw new Error("ENOENT");
    };
    expect(readMemoryInUse(limit, read, rss)).toBe(2_600);
  });

  it("reads cgroup v1 only when v1 gave the limit", () => {
    const read = (v: string) => {
      if (v === "v1") return { current: 2_000, inactiveFile: 500 };
      throw new Error("ENOENT");
    };
    expect(readMemoryInUse(limit, read, rss)).toBe(1_500);
    // v1's root reports the whole machine: never read it for a limit from elsewhere.
    expect(readMemoryInUse({ bytes: 4_000, source: "machine memory" }, read, rss)).toBe(123);
    expect(readMemoryInUse({ bytes: 4_000, source: "FORTRESS_MEMORY_LIMIT_BYTES" }, read, rss)).toBe(123);
  });

  it("reads cgroup v2 whatever gave the limit, since only a container's own cgroup has the file", () => {
    const read = (v: string) => {
      if (v === "v2") return { current: 1_000, inactiveFile: 0 };
      throw new Error("ENOENT");
    };
    expect(readMemoryInUse({ bytes: 4_000, source: "FORTRESS_MEMORY_LIMIT_BYTES" }, read, rss)).toBe(1_000);
  });

  it("is the process's resident memory where no cgroup file can be read", () => {
    const read = () => {
      throw new Error("ENOENT");
    };
    expect(readMemoryInUse(limit, read, rss)).toBe(123);
  });

  it("is never negative, and ignores an unreadable cache figure", () => {
    expect(readMemoryInUse(limit, () => ({ current: 100, inactiveFile: 500 }), rss)).toBe(0);
    expect(readMemoryInUse(limit, () => ({ current: 100, inactiveFile: Number.NaN }), rss)).toBe(100);
  });
});

describe("collectGarbage", () => {
  it("runs a collection where the runtime has one", () => {
    expect(() => collectGarbage()).not.toThrow();
  });
});

describe("transcriptMemoryFor", () => {
  it("weighs a parse at 8, a rebuild at 12 and a tail-first repair at 18 times the transcript, as measured", () => {
    expect(MEMORY_PER_TRANSCRIPT_BYTE).toEqual({ parse: 8, rebuild: 12, repair: 18 });
    expect(transcriptMemoryFor("parse", 1_000)).toBe(8_000);
    expect(transcriptMemoryFor("rebuild", 128 * 1024 * 1024)).toBe(12 * 128 * 1024 * 1024);
    expect(transcriptMemoryFor("repair", 1_000)).toBe(18_000);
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

  it("takes FORTRESS_MEMORY_LIMIT_BYTES over anything it can read", () => {
    const limit = readMemoryLimit(() => `${2 * GiB}`, 16 * GiB, { FORTRESS_MEMORY_LIMIT_BYTES: String(4 * GiB) });
    expect(limit).toEqual({ bytes: 4 * GiB, source: "FORTRESS_MEMORY_LIMIT_BYTES" });
  });

  it("ignores a blank, zero or non-numeric FORTRESS_MEMORY_LIMIT_BYTES", () => {
    for (const bad of ["", " ", "0", "-1", "lots"]) {
      const limit = readMemoryLimit(() => `${2 * GiB}`, 16 * GiB, { FORTRESS_MEMORY_LIMIT_BYTES: bad });
      expect(limit).toEqual({ bytes: 2 * GiB, source: "container memory limit" });
    }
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
