// The vault RPCs that hold a transcript in memory take their share of the
// transcript memory budget first (transcript-memory.ts). These tests hold the
// whole budget and watch each RPC wait, give up, or go on:
//
//   - an inline commit waits inside its deadline, and a wait that uses all of it
//     answers the phase's own typed error without starting the index write, and
//     without counting as a pool deadline;
//   - its memory goes back once its phase has settled, also when the deadline cut
//     the phase short;
//   - a rebuild waits for its memory before it reads the canonical;
//   - the compose dedupe guard stands aside, and the chunk is composed, when no
//     memory is free in time.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { HxDb } from "../src/host/postgres/db";
import { setPoolOutcomeObserver, type PoolOutcome } from "../src/host/postgres/pool-signal";
import type { IngestAttribution } from "../src/ingest/ingest";
import { resetReindexLimiterForTests } from "../src/modules/session-vault/store/reindex-concurrency";
import { handleVaultRpc, resetStaleReindexLogForTests } from "../src/modules/session-vault/store/rpc";
import {
  acquireTranscriptMemory,
  resetTranscriptMemoryForTests,
} from "../src/modules/session-vault/store/transcript-memory";
import type { SessionStore } from "../src/modules/session-vault/store/types";

const BUDGET = 1_000_000;

beforeEach(() => {
  process.env.FORTRESS_DB_RPC_DEADLINE_MS = "60";
  process.env.FORTRESS_TRANSCRIPT_MEMORY_BYTES = String(BUDGET);
  resetTranscriptMemoryForTests();
});
afterEach(() => {
  delete process.env.FORTRESS_DB_RPC_DEADLINE_MS;
  delete process.env.FORTRESS_TRANSCRIPT_MEMORY_BYTES;
  resetTranscriptMemoryForTests();
});

const ATTR: IngestAttribution = { orgExternalId: null, projectExternalId: null, repoSlug: null, deviceId: null };
const KEY = { userId: "u1", family: "claude-cli", sessionId: "s1" };

const record = `${JSON.stringify({
  type: "user",
  uuid: "00000000-0000-4000-8000-000000000001",
  timestamp: "2026-07-01T10:00:00Z",
  message: { content: [{ type: "text", text: "hello" }] },
})}\n`;

function ingestReq() {
  return {
    method: "ingestCommit" as const,
    key: KEY,
    chunkId: "c1",
    replace: false,
    chunkText: record,
    totalBytes: Buffer.byteLength(record),
    componentCount: 1,
    meta: null,
    attribution: ATTR,
  };
}

function selectChain(rows: unknown[]): unknown {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => rows,
    orderBy: () => chain,
  };
  return chain;
}

/** A fake HxDb that counts its transactions and runs `behavior` in each. */
function countingDb(behavior: () => Promise<void> = async () => {}): { db: HxDb; transactions: () => number } {
  let n = 0;
  const db = {
    transaction: async () => {
      n += 1;
      await behavior();
      return null; // a dedupe-style no-op commit
    },
    select: () => selectChain([]),
    // recordChunkIntent's insert: fails, which noteChunkIntent swallows and logs
    insert: () => {
      throw new Error("no intents in this fake");
    },
  } as unknown as HxDb;
  return { db, transactions: () => n };
}

const noopStore = {} as SessionStore;

/** Whether the whole budget is free right now: a full-size request is granted
 *  within a few milliseconds. */
async function budgetIsFree(): Promise<boolean> {
  try {
    const release = await acquireTranscriptMemory(BUDGET, { signal: AbortSignal.timeout(20) });
    release();
    return true;
  } catch {
    return false;
  }
}

describe("an inline commit takes its chunk's share of the budget first", () => {
  test("a wait that uses the whole deadline answers db_unavailable:ingest_commit, starts no index write, and is no pool deadline", async () => {
    const hold = await acquireTranscriptMemory(BUDGET);
    const { db, transactions } = countingDb();
    const seen: PoolOutcome[] = [];
    setPoolOutcomeObserver((o) => seen.push(o));
    try {
      await expect(handleVaultRpc(noopStore, ingestReq(), () => db)).rejects.toThrow("db_unavailable:ingest_commit");
      expect(transactions()).toBe(0);
      expect(seen).toEqual([]);
    } finally {
      setPoolOutcomeObserver(null);
      hold();
    }
    // Room again: the same commit goes through, and its memory comes back.
    await handleVaultRpc(noopStore, ingestReq(), () => db);
    expect(transactions()).toBe(1);
    expect(await budgetIsFree()).toBe(true);
  });

  test("an agent lane's commit waits the same way", async () => {
    const hold = await acquireTranscriptMemory(BUDGET);
    const { db, transactions } = countingDb();
    try {
      await expect(
        handleVaultRpc(noopStore, { ...ingestReq(), method: "ingestAgentCommit", agentId: "a1" }, () => db),
      ).rejects.toThrow("db_unavailable:agent_commit");
      expect(transactions()).toBe(0);
    } finally {
      hold();
    }
  });

  test("a commit cut short by the deadline gives its memory back only once its phase has settled", async () => {
    let finish: (() => void) | null = null;
    const { db } = countingDb(() => new Promise<void>((r) => (finish = r)));
    await expect(handleVaultRpc(noopStore, ingestReq(), () => db)).rejects.toThrow("db_unavailable:ingest_commit");
    // The phase still runs (its transaction has not rolled back): its share is held.
    expect(await budgetIsFree()).toBe(false);
    finish!();
    await new Promise((r) => setTimeout(r, 10));
    expect(await budgetIsFree()).toBe(true);
  });
});

describe("a rebuild takes its share before it reads the canonical", () => {
  test("it waits for room, then reads", async () => {
    // Its caller still waits: the wait below is well inside the deadline.
    process.env.FORTRESS_DB_RPC_DEADLINE_MS = "2000";
    resetReindexLimiterForTests();
    let reads = 0;
    const store = {
      statCanonical: async () => Buffer.byteLength(record),
      readCanonicalText: async () => {
        reads += 1;
        return record;
      },
    } as unknown as SessionStore;
    const { db } = countingDb();
    const hold = await acquireTranscriptMemory(BUDGET);
    try {
      const rebuild = handleVaultRpc(
        store,
        {
          method: "reindexCanonical" as const,
          key: KEY,
          chunkId: "r1",
          replace: true,
          componentCount: 1,
          meta: null,
          attribution: ATTR,
        },
        () => db,
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(reads).toBe(0);
      hold();
      const res = await rebuild;
      expect(res.method).toBe("reindexCanonical");
      expect(reads).toBe(1);
      expect(await budgetIsFree()).toBe(true);
    } finally {
      hold();
      resetReindexLimiterForTests();
    }
  });
});

describe("a rebuild whose caller has stopped waiting is not run", () => {
  const rebuildReq = (chunkId: string) => ({
    method: "reindexCanonical" as const,
    key: KEY,
    chunkId,
    replace: true,
    componentCount: 1,
    meta: null,
    attribution: ATTR,
  });

  test("one still waiting for its memory at the deadline answers the deadline's error and never reads", async () => {
    resetReindexLimiterForTests();
    resetStaleReindexLogForTests();
    let reads = 0;
    const store = {
      statCanonical: async () => Buffer.byteLength(record),
      readCanonicalText: async () => {
        reads += 1;
        return record;
      },
    } as unknown as SessionStore;
    const { db, transactions } = countingDb();
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m) } as never;
    const hold = await acquireTranscriptMemory(BUDGET);
    try {
      await expect(handleVaultRpc(store, rebuildReq("r-mem"), () => db, undefined, null, logger)).rejects.toThrow(
        "db_unavailable:reindex_canonical",
      );
      expect(reads).toBe(0);
      expect(transactions()).toBe(0);
      expect(warnings).toEqual(["reindexCanonical: rebuilds not run — their caller had stopped waiting"]);
    } finally {
      hold();
      resetReindexLimiterForTests();
    }
    // It left the memory queue: the whole budget is free again.
    expect(await budgetIsFree()).toBe(true);
  });

  test("one that waited for its slot past the deadline is not run", async () => {
    process.env.FORTRESS_REINDEX_MAX_CONCURRENCY = "1";
    resetReindexLimiterForTests();
    resetStaleReindexLogForTests();
    let reads = 0;
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const store = {
      statCanonical: async () => Buffer.byteLength(record),
      readCanonicalText: async () => {
        reads += 1;
        if (reads === 1) await firstHeld; // the first rebuild keeps the one slot
        return record;
      },
    } as unknown as SessionStore;
    const { db } = countingDb();
    try {
      const first = handleVaultRpc(store, rebuildReq("r-first"), () => db);
      const second = handleVaultRpc(store, rebuildReq("r-second"), () => db);
      const secondDone = second.then(
        () => "answered",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      await new Promise((r) => setTimeout(r, 100)); // past the 60 ms deadline
      releaseFirst();
      await first;
      expect(await secondDone).toBe("db_unavailable:reindex_canonical");
      expect(reads).toBe(1); // only the first read its canonical
    } finally {
      releaseFirst();
      delete process.env.FORTRESS_REINDEX_MAX_CONCURRENCY;
      resetReindexLimiterForTests();
    }
  });
});

describe("the compose dedupe guard", () => {
  test("stands aside when no memory is free in time, and the chunk is composed", async () => {
    let composed = 0;
    const store = {
      readChunkText: async () => record,
      appendChunkToCanonical: async () => {
        composed += 1;
        return { totalBytes: 42, componentCount: 2 };
      },
    } as unknown as SessionStore;
    const { db } = countingDb();
    const warned: string[] = [];
    const logger = { warn: (m: string) => warned.push(m) };
    const hold = await acquireTranscriptMemory(BUDGET);
    try {
      const res = await handleVaultRpc(
        store,
        { method: "appendChunkToCanonical" as const, key: KEY, chunkId: "c1", replace: false },
        () => db,
        undefined,
        null,
        logger,
      );
      expect(res).toEqual({ method: "appendChunkToCanonical", value: { totalBytes: 42, componentCount: 2 } });
      expect(composed).toBe(1);
      expect(warned).toContain("dedupe guard: no transcript memory free in time — composed without judging");
    } finally {
      hold();
    }
  }, 10_000);
});
