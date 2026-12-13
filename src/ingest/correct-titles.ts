// Corrective title pass (MC-2606 follow-up).
//
// #89 stamped `title_source='fallback'` first-message *guesses* on sessions that
// reached the fortress without a `meta.title` — and empty-string/null-title stubs
// exist too (mirror empties, agent-lane parent stubs, derive-returned-null). The
// REAL title (custom-title / ai-title / codex thread_meta) lives in the canonical
// the fortress already holds. This pass re-derives it with the tier-A cascade and
// applies a **title-only, CAS-guarded UPDATE** — never `ingestCommit`/`replace`,
// so it touches no turns or embeddings, cannot resurrect a tombstone (it only
// UPDATEs an existing id; a purged row matches 0 rows), and is fully idempotent.
// Claude rows flip to their real ai-title/custom-title; codex/untitled rows keep
// the floor (skip-no-op). PACED (bounded batch + inter-batch delay) so the
// canonical downloads don't hammer the object store. Non-throwing per row.
//
// Intended trigger: fold into G's boot-drain (auto each deploy, self-limiting) —
// a Railway fortress has no one-off command surface. Safe to re-run.

import { sanitizeDbError } from "../host/postgres/sanitize";
import { and, asc, eq, gt, inArray, isNull, like, or } from "drizzle-orm";

import type { HxDb } from "../host/postgres/db";
import { hxSessions } from "../host/postgres/schema/sessions";
import { hxTurns } from "../host/postgres/schema/transcript";
import { hxRepos, hxUsers } from "../host/postgres/schema/dimensions";
import type { SessionStore } from "../modules/session-vault/store/types";
import { maxCanonicalBytes } from "../modules/session-vault/store/limits";
import { acquireTranscriptMemory, transcriptMemoryFor } from "../modules/session-vault/store/transcript-memory";
import { deriveFallbackTitle, isInjectedUserTitleText } from "./derive-title";
import { extractRealTitle } from "./real-title";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

export interface CorrectTitlesOptions {
  /** Rows per batch (each row = one canonical download). Default 100. */
  batchSize?: number;
  /** Delay between batches, ms — paces store I/O. Default 250. */
  batchDelayMs?: number;
  /** Optional ceiling on rows examined (safety bound). Default: no cap. */
  maxRows?: number;
  /** Injected sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
  logger?: { warn?(message: string, fields?: Record<string, unknown>): void };
}

export interface CorrectTitlesResult {
  scanned: number;
  corrected: number;
  skippedNoRealTitle: number;
  skippedNoop: number;
  /** Canonicals over the whole-read cap (maxCanonicalBytes), never read. */
  skippedTooLarge: number;
  errors: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Re-title every fallback / empty / null-title session from its canonical, using
 * the tier-A real-title cascade. Returns per-run stats. Never throws.
 */
export async function correctTitles(
  db: HxDb,
  store: SessionStore,
  opts: CorrectTitlesOptions = {},
): Promise<CorrectTitlesResult> {
  const batchSize = opts.batchSize ?? 100;
  const batchDelayMs = opts.batchDelayMs ?? 250;
  const sleep = opts.sleep ?? defaultSleep;
  const res: CorrectTitlesResult = {
    scanned: 0,
    corrected: 0,
    skippedNoRealTitle: 0,
    skippedNoop: 0,
    skippedTooLarge: 0,
    errors: 0,
  };

  // '' and NULL both count as absent; 'fallback' is a first-message guess to replace.
  // Bounded to the families whose REAL title lives IN the canonical (Claude
  // custom-title / ai-title records). Codex writes no title record at all and
  // workbench titles arrive as commit metadata, so those fallbacks are legitimate —
  // reading their canonicals (incl. multi-hundred-MB codex rollouts) each pass would
  // be pure waste and a heap risk this pass exists to avoid. Any real title for
  // ANY family is still applied at ingest time by the tier-A cascade.
  const candidate = and(
    inArray(hxSessions.family, ["claude-cli", "claude-desktop"]),
    or(eq(hxSessions.titleSource, "fallback"), isNull(hxSessions.title), eq(hxSessions.title, "")),
  );

  let cursor = ZERO_UUID;
  for (;;) {
    if (opts.maxRows != null && res.scanned >= opts.maxRows) break;
    const rows = await db
      .select({
        id: hxSessions.id,
        family: hxSessions.family,
        sessionId: hxSessions.sessionId,
        title: hxSessions.title,
        titleSource: hxSessions.titleSource,
        externalUserId: hxUsers.externalId,
      })
      .from(hxSessions)
      .innerJoin(hxUsers, eq(hxUsers.id, hxSessions.userId))
      .where(and(isNull(hxSessions.deletedAt), candidate, gt(hxSessions.id, cursor)))
      .orderBy(asc(hxSessions.id))
      .limit(batchSize);
    if (rows.length === 0) break;

    for (const row of rows) {
      cursor = row.id;
      res.scanned += 1;
      let releaseMemory: (() => void) | null = null;
      try {
        const canonicalKey = { userId: row.externalUserId, family: row.family, sessionId: row.sessionId };
        // This read had no bound. The title scan parses every line of the whole
        // transcript, and this pass runs after every start, so one oversized
        // canonical could take a fresh daemon's memory with it. Size it first:
        // over the whole-read cap it is skipped, as every other whole read skips
        // one, and under it the read takes its share of the transcript memory
        // budget (transcript-memory.ts). A size the store does not report is
        // taken at the cap.
        let size: number | null = null;
        try {
          size = await store.statCanonical(canonicalKey);
        } catch {
          // Unknown size: taken at the cap below. The read reports what is wrong.
        }
        if (size != null && size > maxCanonicalBytes()) {
          res.skippedTooLarge += 1;
          continue;
        }
        releaseMemory = await acquireTranscriptMemory(transcriptMemoryFor("parse", size ?? maxCanonicalBytes()));
        const canonical = await store.readCanonicalText(canonicalKey);
        const real = extractRealTitle(canonical);
        if (!real) {
          res.skippedNoRealTitle += 1;
          continue;
        }
        // A title-only no-op is when BOTH text and provenance already match. When
        // the text matches but the source is still 'fallback'/null (the LETAIR-462
        // desktop mislabels — a real title stamped as a floor), fall through so the
        // CAS below corrects the source and the row leaves the candidate set.
        if (real.title === row.title && row.titleSource === real.titleSource) {
          res.skippedNoop += 1;
          continue;
        }
        // Title-only CAS: re-check the fallback/absent state at write time so a
        // concurrent live ingest that set a real title makes this a no-op.
        const updated = await db
          .update(hxSessions)
          .set({ title: real.title, titleSource: real.titleSource, updatedAt: new Date().toISOString() })
          .where(and(eq(hxSessions.id, row.id), candidate))
          .returning({ id: hxSessions.id });
        if (updated.length > 0) res.corrected += 1;
        else res.skippedNoop += 1;
      } catch (err) {
        // A missing canonical (404) or a transient store error must never abort
        // the pass — this session keeps its current title and is retried next run.
        res.errors += 1;
        opts.logger?.warn?.("correct-titles: skipped one session", {
          err: sanitizeDbError(err),
          sessionId: row.sessionId,
          family: row.family,
        });
      } finally {
        releaseMemory?.();
      }
    }

    if (rows.length < batchSize) break;
    if (batchDelayMs > 0) await sleep(batchDelayMs);
  }

  return res;
}

export interface CorrectInjectedTitlesResult {
  scanned: number;
  corrected: number;
  skipped: number;
}

/**
 * Re-derive the fallback TITLE for sessions whose current fallback is a harness/
 * codex-INJECTED first message (`<recommended_plugins>`, `# AGENTS.md`, `Caveat:`,
 * …). The old derivation took the FIRST user turn as the title, so codex's injected
 * context — which it prepends as `user` messages — became the session name on ~600
 * prod sessions. This re-derives from the first NON-injected indexed user turn,
 * working off the ALREADY-INDEXED turns: no canonical download, so it is
 * size-independent (heals the oversized ones the read cap refuses) and cheap.
 *
 * CAS-guarded to a still-injected fallback (a concurrent real-title correction
 * wins), title_source stays `fallback` (it is still a floor, just a truthful one),
 * paced, and never throws — a per-row failure is skipped, not fatal.
 */
export async function correctInjectedFallbackTitles(
  db: HxDb,
  opts: CorrectTitlesOptions = {},
): Promise<CorrectInjectedTitlesResult> {
  const batchSize = opts.batchSize ?? 100;
  const batchDelayMs = opts.batchDelayMs ?? 250;
  const sleep = opts.sleep ?? defaultSleep;
  const res: CorrectInjectedTitlesResult = { scanned: 0, corrected: 0, skipped: 0 };

  // Candidate PREFILTER — all tag-/caveat-/hash-opening fallback titles. It is a
  // superset on purpose: a REAL prompt that merely opens with one of these
  // characters has a non-injected first turn, so it re-derives to itself and the
  // CAS below skips it. Broad here + precise `isInjectedUserTitleText` in the
  // re-derivation = complete (every injected header) and safe (no real title
  // clobbered).
  const injectedTitle = or(
    like(hxSessions.title, "<%"),
    like(hxSessions.title, "Caveat:%"),
    like(hxSessions.title, "#%"),
  );

  let cursor = ZERO_UUID;
  for (;;) {
    if (opts.maxRows != null && res.scanned >= opts.maxRows) break;
    const rows = await db
      .select({
        id: hxSessions.id,
        title: hxSessions.title,
        cwd: hxSessions.cwd,
        repoSlug: hxRepos.slug,
      })
      .from(hxSessions)
      .leftJoin(hxRepos, eq(hxRepos.id, hxSessions.repoId))
      .where(
        and(
          isNull(hxSessions.deletedAt),
          eq(hxSessions.titleSource, "fallback"),
          injectedTitle,
          gt(hxSessions.id, cursor),
        ),
      )
      .orderBy(asc(hxSessions.id))
      .limit(batchSize);
    if (rows.length === 0) break;

    for (const row of rows) {
      cursor = row.id;
      res.scanned += 1;
      // The injectedTitle LIKE filter already excludes NULL, but narrow for the CAS.
      const currentTitle = row.title;
      if (!currentTitle) {
        res.skipped += 1;
        continue;
      }
      try {
        // First user turn the person actually typed — a small window is enough,
        // the injected block is 1-2 messages before the real prompt.
        const firstUsers = await db
          .select({ text: hxTurns.text })
          .from(hxTurns)
          .where(
            and(
              eq(hxTurns.sessionId, row.id),
              isNull(hxTurns.agentId),
              eq(hxTurns.kind, "user_text"),
            ),
          )
          .orderBy(asc(hxTurns.seq))
          .limit(8);
        const firstReal = firstUsers.find((u) => !isInjectedUserTitleText(u.text))?.text ?? null;
        const derived = deriveFallbackTitle(firstReal, row.cwd, row.repoSlug);
        if (!derived || derived === currentTitle) {
          res.skipped += 1;
          continue;
        }
        // CAS: rewrite only while the title is STILL the injected fallback, so a
        // real user/AI title that landed meanwhile is never clobbered.
        const updated = await db
          .update(hxSessions)
          .set({ title: derived, updatedAt: new Date().toISOString() })
          .where(
            and(
              eq(hxSessions.id, row.id),
              eq(hxSessions.title, currentTitle),
              eq(hxSessions.titleSource, "fallback"),
            ),
          )
          .returning({ id: hxSessions.id });
        if (updated.length > 0) res.corrected += 1;
        else res.skipped += 1;
      } catch (err) {
        res.skipped += 1;
        opts.logger?.warn?.("correct-injected-titles: skipped one session", {
          err: sanitizeDbError(err),
          sessionId: row.id,
        });
      }
    }

    if (rows.length < batchSize) break;
    if (batchDelayMs > 0) await sleep(batchDelayMs);
  }

  return res;
}
