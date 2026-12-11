// One Durable Object per Artifacts repository (named by the Artifacts
// repository name). It does the jobs that need per-repository state:
//
// 1. Token cache. The proxy presents short-lived Artifacts tokens
//    upstream. Without a cache every clone would mint one (an Artifacts
//    operation that is billed and rate limited). Tokens live in the
//    object's storage, so an eviction does not cost a mint, and a token is
//    renewed when less than a fifth of its life remains, so a request
//    never carries a token that expires mid-transfer.
//
//    A Durable Object is single-threaded but not serial across awaits: its
//    input gate holds only during storage operations, and while one request
//    waits on the Artifacts binding another request runs. So concurrent
//    cold requests are de-duplicated explicitly with an in-flight promise
//    per scope; only one of them mints.
//
// 2. Push-event outbox. The proxy learns which refs a push updated only
//    after the response has started streaming, inside waitUntil, where a
//    failed queue send would otherwise be lost. Instead it hands the events
//    to this object, which persists them first and sends them from an
//    alarm, in batches the Queues limits allow, retrying with backoff
//    until the queue accepts them. Durable storage plus alarms make the
//    hand-off at-least-once.
//
// 3. Event feed. Every event the outbox takes is also appended, in the
//    same storage write, to a numbered log that readers page through by
//    sequence number (GET .../events). The newest FEED_RETAIN events are
//    kept. A reader can wait for the next event instead of polling: the
//    object holds the call until an event is appended or the wait ends.
//
// 4. Stored bytes. What the repository keeps in the LFS bucket, Git LFS
//    objects and registry blobs counted apart, so an upload past the
//    repository's limit is refused (src/git/lfs.ts, src/oci/registry.ts).

import type { CheckEvent } from "../events/check";
import type { IssueEvent } from "../events/issue";
import { DurableObject } from "cloudflare:workers";
import type { PullRequestEvent } from "../events/pull";
import type { PushEvent } from "../events/push";

// What the outbox carries to the PUSH_EVENTS queue.
export type RepoEvent = PushEvent | PullRequestEvent | CheckEvent | IssueEvent;
import { artifactsErrorCode, errorMessage } from "./errors";

export type ArtifactsScope = "read" | "write";

// Errors are returned as data: an ArtifactsError thrown here would reach
// the caller through RPC without a guaranteed `code`.
export type TokenResult =
  | { readonly ok: true; readonly token: string }
  | {
      readonly ok: false;
      readonly code: ArtifactsErrorCode | null;
      readonly message: string;
    };

interface CachedToken {
  readonly plaintext: string;
  // Unix milliseconds.
  readonly expiresAt: number;
}

interface PushLock {
  readonly token: string;
  // Unix milliseconds.
  readonly expiresAt: number;
}

interface OutboxState {
  readonly attempts: number;
}

const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 31_536_000;

// Queues limits (developers.cloudflare.com/queues/platform/limits): at most
// 100 messages and 256 KB per sendBatch, 128 KB per message. Batches are
// cut below both, with headroom for per-message overhead.
export const QUEUE_BATCH_MAX_MESSAGES = 100;
export const QUEUE_BATCH_MAX_BYTES = 200 * 1024;
const OUTBOX_PREFIX = "outbox:";
const FEED_PREFIX = "feed:";
const FEED_SEQ = "feed-seq";
// A finding a writer allowed: pushes carrying it are let through.
export interface AllowedSecret {
  readonly fingerprint: string;
  readonly kind: string;
  readonly path: string;
  readonly by: string;
  readonly at: string;
  readonly reason: string;
}

export interface SecretScanningOff {
  readonly by: string;
  readonly at: string;
}

const SECRET_SCANNING_OFF = "secret-scanning-off";
const ALLOWED_SECRET_PREFIX = "secret-allowed:";
export const MAX_ALLOWED_SECRETS = 500;

// Events the feed keeps per repository; older ones are pruned.
export const FEED_RETAIN = 10_000;
export const MAX_FEED_PAGE = 100;
export const MAX_FEED_WAIT_MS = 25_000;

export type FeedEvent = RepoEvent & { readonly seq: number };

export interface FeedPage {
  readonly events: readonly FeedEvent[];
  // The sequence number to pass as `after` next time.
  readonly next: number;
  // True when events after `after` were pruned before this read.
  readonly gap: boolean;
}

// What a repository keeps in the LFS bucket, counted apart.
export type StorageKind = "lfs" | "oci";
const storageKey = (kind: StorageKind, generation: string) =>
  `storage-bytes:${kind}:${generation}`;

const feedKey = (seq: number) =>
  `${FEED_PREFIX}${seq.toString().padStart(15, "0")}`;
const MAX_BACKOFF_MS = 5 * 60 * 1000;

export class RepoObject extends DurableObject<Env> {
  readonly #minting = new Map<ArtifactsScope, Promise<TokenResult>>();
  // Readers waiting for the next feed event.
  readonly #waiters = new Set<() => void>();

  // ---- token cache ------------------------------------------------------

  async getToken(
    artifactsName: string,
    scope: ArtifactsScope,
  ): Promise<TokenResult> {
    const ttl = this.#ttlSeconds();
    const cached = await this.ctx.storage.get<CachedToken>(`token:${scope}`);
    if (
      cached !== undefined &&
      cached.expiresAt - Date.now() > (ttl * 1000) / 5
    ) {
      return { ok: true, token: cached.plaintext };
    }
    const inFlight = this.#minting.get(scope);
    if (inFlight !== undefined) return inFlight;
    const minting = this.#mint(artifactsName, scope, ttl).finally(() =>
      this.#minting.delete(scope),
    );
    this.#minting.set(scope, minting);
    return minting;
  }

  async #mint(
    artifactsName: string,
    scope: ArtifactsScope,
    ttl: number,
  ): Promise<TokenResult> {
    try {
      using repo = await this.env.ARTIFACTS.get(artifactsName);
      const minted = await repo.createToken(scope, ttl);
      const expiresAt = Date.parse(minted.expiresAt);
      await this.ctx.storage.put<CachedToken>(`token:${scope}`, {
        plaintext: minted.plaintext,
        expiresAt: Number.isNaN(expiresAt)
          ? Date.now() + ttl * 1000
          : expiresAt,
      });
      return { ok: true, token: minted.plaintext };
    } catch (error) {
      return {
        ok: false,
        code: artifactsErrorCode(error),
        message: errorMessage(error),
      };
    }
  }

  // Forgets the cached tokens, for example after Artifacts refused one or
  // the repository is being deleted.
  async clearTokens(): Promise<void> {
    await this.ctx.storage.delete(["token:read", "token:write"]);
  }

  // ---- push lock ---------------------------------------------------------

  // Pushes that update a protected branch are checked after Artifacts has
  // applied them and reverted when they were not fast-forwards. Two such
  // pushes to one repository must not interleave, or one could revert on
  // top of the other, so each takes this lock for the duration. The lock
  // expires on its own, so a Worker that dies holding it delays the next
  // push by at most ttlMs. Both operations are single storage calls, which
  // hold the object's input gate, so acquire is atomic.
  async acquirePushLock(ttlMs: number): Promise<string | null> {
    const current = await this.ctx.storage.get<PushLock>("push-lock");
    const now = Date.now();
    if (current !== undefined && current.expiresAt > now) return null;
    const lock: PushLock = {
      token: crypto.randomUUID(),
      expiresAt: now + ttlMs,
    };
    await this.ctx.storage.put("push-lock", lock);
    return lock.token;
  }

  // Extends a held lock. The holder calls this once its upload is done,
  // so the verification that follows is covered however long the upload
  // took; a token that no longer holds the lock gets false.
  async renewPushLock(token: string, ttlMs: number): Promise<boolean> {
    const current = await this.ctx.storage.get<PushLock>("push-lock");
    if (current?.token !== token || current.expiresAt <= Date.now())
      return false;
    await this.ctx.storage.put<PushLock>("push-lock", {
      token,
      expiresAt: Date.now() + ttlMs,
    });
    return true;
  }

  async releasePushLock(token: string): Promise<void> {
    const current = await this.ctx.storage.get<PushLock>("push-lock");
    if (current?.token === token) await this.ctx.storage.delete("push-lock");
  }

  // ---- push-event outbox -----------------------------------------------

  // Persists events and schedules their delivery. Returns once they are
  // durable, which is the only thing the caller needs to wait for.
  async enqueuePushEvents(events: readonly RepoEvent[]): Promise<void> {
    if (events.length === 0) return;
    // A time-ordered key keeps delivery in push order across calls.
    const base = `${OUTBOX_PREFIX}${Date.now().toString().padStart(15, "0")}:${crypto.randomUUID()}:`;
    const entries: Record<string, unknown> = {};
    events.forEach((event, index) => {
      entries[`${base}${index.toString().padStart(6, "0")}`] = event;
    });
    // The feed's numbers are taken from storage under the input gate, which
    // holds from this read to the writes below, so two calls never share
    // one.
    const last = (await this.ctx.storage.get<number>(FEED_SEQ)) ?? 0;
    events.forEach((event, index) => {
      const seq = last + index + 1;
      entries[feedKey(seq)] = { ...event, seq } satisfies FeedEvent;
    });
    const seq = last + events.length;
    entries[FEED_SEQ] = seq;
    // put() with an object writes at most 128 keys per call.
    const keys = Object.keys(entries);
    for (let offset = 0; offset < keys.length; offset += 128) {
      const slice: Record<string, unknown> = {};
      for (const key of keys.slice(offset, offset + 128))
        slice[key] = entries[key];
      await this.ctx.storage.put(slice);
    }
    await this.#pruneFeed(seq);
    for (const wake of [...this.#waiters]) wake();
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now());
    }
  }

  // ---- event feed ------------------------------------------------------------

  // The events after `after`, oldest first, at most `limit`. With no
  // `after`, the newest `limit` events. When none are there yet and
  // `waitMs` is positive, waits up to that long for one.
  async readFeed(
    after: number | null,
    limit: number,
    waitMs: number,
  ): Promise<FeedPage> {
    const size = Math.max(1, Math.min(MAX_FEED_PAGE, limit));
    const wait = Math.max(0, Math.min(MAX_FEED_WAIT_MS, waitMs));
    if (wait === 0 || after === null) return this.#feedPage(after, size);
    // The waiter is registered before the read, so an event stored while
    // the read is in flight still wakes this reader.
    let woken = false;
    let wake = () => {
      woken = true;
    };
    const waiter = () => wake();
    this.#waiters.add(waiter);
    try {
      const page = await this.#feedPage(after, size);
      if (page.events.length > 0 || page.gap) return page;
      if (!woken)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      return await this.#feedPage(after, size);
    } finally {
      this.#waiters.delete(waiter);
    }
  }

  // The first event of `generation` the feed still keeps, or null when it
  // keeps none. Older numbers belong to a deleted repository of the same
  // name, or were pruned. Where a generation starts is found once, by a
  // scan from the oldest kept event, and remembered.
  async feedEarliest(generation: string): Promise<number | null> {
    const key = `feed-first:${generation}`;
    let first = await this.ctx.storage.get<number>(key);
    if (first === undefined) {
      let start: string | undefined;
      scan: for (;;) {
        const page = await this.ctx.storage.list<FeedEvent>({
          prefix: FEED_PREFIX,
          ...(start === undefined ? {} : { start }),
          limit: 128,
        });
        for (const event of page.values()) {
          if (event.generation === generation) {
            first = event.seq;
            break scan;
          }
          start = feedKey(event.seq + 1);
        }
        if (page.size < 128) break;
      }
      if (first === undefined) return null;
      await this.ctx.storage.put(key, first);
    }
    const oldest = (
      await this.ctx.storage.list<FeedEvent>({ prefix: FEED_PREFIX, limit: 1 })
    )
      .values()
      .next().value;
    return oldest === undefined ? null : Math.max(first, oldest.seq);
  }

  async #feedPage(after: number | null, limit: number): Promise<FeedPage> {
    const last = (await this.ctx.storage.get<number>(FEED_SEQ)) ?? 0;
    // A cursor past the end was never handed out by this feed: start over
    // from here.
    if (after !== null && after > last)
      return { events: [], next: last, gap: true };
    const from = after === null ? Math.max(0, last - limit) : after;
    const listed = await this.ctx.storage.list<FeedEvent>({
      prefix: FEED_PREFIX,
      start: feedKey(from + 1),
      limit,
    });
    const events = [...listed.values()];
    const first = events[0]?.seq;
    return {
      events,
      next: events.at(-1)?.seq ?? (after === null ? last : after),
      // Events between `after` and the first one returned were pruned.
      gap:
        after !== null &&
        ((first !== undefined && first > after + 1) ||
          (first === undefined && last > after)),
    };
  }

  // Deletes events older than the newest FEED_RETAIN, a page at a time,
  // until none are left (one call can append more than a page).
  async #pruneFeed(seq: number): Promise<void> {
    const keep = seq - FEED_RETAIN;
    if (keep <= 0) return;
    for (;;) {
      const old = await this.ctx.storage.list({
        prefix: FEED_PREFIX,
        end: feedKey(keep + 1),
        limit: 128,
      });
      if (old.size === 0) return;
      await this.ctx.storage.delete([...old.keys()]);
    }
  }

  // Forgets the feed, when the repository is deleted.
  async clearFeed(): Promise<void> {
    for (;;) {
      const page = await this.ctx.storage.list({
        prefix: FEED_PREFIX,
        limit: 128,
      });
      if (page.size === 0) break;
      await this.ctx.storage.delete([...page.keys()]);
    }
    const firsts = await this.ctx.storage.list({ prefix: "feed-first:" });
    if (firsts.size > 0) await this.ctx.storage.delete([...firsts.keys()]);
    // The sequence number is kept, so numbers only grow across a delete
    // and re-create: an old cursor never lands inside the new feed.
  }

  // ---- secret scanning --------------------------------------------------
  //
  // Whether pushes are scanned (on unless an admin turned it off), and the
  // findings writers allowed, by fingerprint (src/git/secrets.ts). Kept
  // here, beside the push lock, so the proxy asks one object per push.

  async secretScanningEnabled(): Promise<boolean> {
    return (
      (await this.ctx.storage.get<SecretScanningOff>(SECRET_SCANNING_OFF)) ===
      undefined
    );
  }

  async secretScanningSettings(): Promise<{
    off: SecretScanningOff | null;
    allowed: AllowedSecret[];
  }> {
    const off =
      (await this.ctx.storage.get<SecretScanningOff>(SECRET_SCANNING_OFF)) ??
      null;
    const allowed = await this.ctx.storage.list<AllowedSecret>({
      prefix: ALLOWED_SECRET_PREFIX,
      limit: MAX_ALLOWED_SECRETS,
    });
    return {
      off,
      allowed: [...allowed.values()].sort((a, b) => b.at.localeCompare(a.at)),
    };
  }

  // False when the list is full.
  // The stored entry and whether this call stored it (an allowance
  // already there is kept as it was), or null when the list is full.
  async allowSecret(
    entry: AllowedSecret,
  ): Promise<{ entry: AllowedSecret; created: boolean } | null> {
    const key = `${ALLOWED_SECRET_PREFIX}${entry.fingerprint}`;
    const existing = await this.ctx.storage.get<AllowedSecret>(key);
    if (existing !== undefined) return { entry: existing, created: false };
    const count = (
      await this.ctx.storage.list({
        prefix: ALLOWED_SECRET_PREFIX,
        limit: MAX_ALLOWED_SECRETS,
      })
    ).size;
    if (count >= MAX_ALLOWED_SECRETS) return null;
    await this.ctx.storage.put(key, entry);
    return { entry, created: true };
  }

  async revokeSecret(fingerprint: string): Promise<boolean> {
    return this.ctx.storage.delete(`${ALLOWED_SECRET_PREFIX}${fingerprint}`);
  }

  async setSecretScanning(off: SecretScanningOff | null): Promise<void> {
    if (off === null) await this.ctx.storage.delete(SECRET_SCANNING_OFF);
    else await this.ctx.storage.put(SECRET_SCANNING_OFF, off);
  }

  // Forgets both, when the repository is deleted.
  async clearSecretScanning(): Promise<void> {
    await this.ctx.storage.delete(SECRET_SCANNING_OFF);
    for (;;) {
      const page = await this.ctx.storage.list({
        prefix: ALLOWED_SECRET_PREFIX,
        limit: 128,
      });
      if (page.size === 0) break;
      await this.ctx.storage.delete([...page.keys()]);
    }
  }

  // ---- stored bytes -----------------------------------------------------
  //
  // Counted per generation, as the bucket's keys are, so a repository
  // deleted and made again under its name starts from nothing. Counted as
  // uploads land: bytes stored before the count began are not in it.

  async storageUsed(kind: StorageKind, generation: string): Promise<number> {
    return (
      (await this.ctx.storage.get<number>(storageKey(kind, generation))) ?? 0
    );
  }

  // Adds `bytes` when the total stays within `limit`; false otherwise.
  // Nothing but the storage calls awaits between the read and the write,
  // and those hold the input gate (as in acquirePushLock), so two uploads
  // cannot both take the last room.
  async reserveStorage(
    kind: StorageKind,
    generation: string,
    bytes: number,
    limit: number,
  ): Promise<boolean> {
    const key = storageKey(kind, generation);
    const used = (await this.ctx.storage.get<number>(key)) ?? 0;
    if (used + bytes > limit) return false;
    await this.ctx.storage.put(key, used + bytes);
    return true;
  }

  // Gives back what reserveStorage took, for an upload that did not land.
  async releaseStorage(
    kind: StorageKind,
    generation: string,
    bytes: number,
  ): Promise<void> {
    const key = storageKey(kind, generation);
    const used = (await this.ctx.storage.get<number>(key)) ?? 0;
    await this.ctx.storage.put(key, Math.max(0, used - bytes));
  }

  // Number of events not yet accepted by the queue (for tests and ops).
  async pendingPushEvents(): Promise<number> {
    return (await this.ctx.storage.list({ prefix: OUTBOX_PREFIX })).size;
  }

  override async alarm(): Promise<void> {
    const pending = await this.ctx.storage.list<RepoEvent>({
      prefix: OUTBOX_PREFIX,
      limit: 1000,
    });
    if (pending.size === 0) {
      await this.ctx.storage.delete("outbox-state");
      return;
    }
    const batches = batchForQueue([...pending.entries()]);
    try {
      for (const batch of batches) {
        await this.env.PUSH_EVENTS.sendBatch(
          batch.map(([, body]) => ({ body, contentType: "json" as const })),
        );
        await this.ctx.storage.delete(batch.map(([key]) => key));
      }
    } catch (error) {
      const state = (await this.ctx.storage.get<OutboxState>(
        "outbox-state",
      )) ?? { attempts: 0 };
      const attempts = state.attempts + 1;
      await this.ctx.storage.put<OutboxState>("outbox-state", { attempts });
      const delay = Math.min(
        MAX_BACKOFF_MS,
        1000 * 2 ** Math.min(attempts, 16),
      );
      console.error(
        JSON.stringify({
          level: "error",
          event: "outbox.send_failed",
          attempts,
          delayMs: delay,
          message: errorMessage(error),
        }),
      );
      await this.ctx.storage.setAlarm(Date.now() + delay);
      return;
    }
    await this.ctx.storage.delete("outbox-state");
    // More than one listing's worth was waiting: continue straight away.
    if (pending.size === 1000) await this.ctx.storage.setAlarm(Date.now());
  }

  #ttlSeconds(): number {
    const configured = Number.parseInt(
      this.env.ARTIFACTS_TOKEN_TTL_SECONDS,
      10,
    );
    if (!Number.isFinite(configured)) return 3600;
    return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, configured));
  }
}

// Splits outbox entries into sendBatch-sized groups by count and by
// serialised size.
export function batchForQueue<T>(
  entries: readonly (readonly [string, T])[],
): (readonly [string, T])[][] {
  const batches: (readonly [string, T])[][] = [];
  let current: (readonly [string, T])[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const size =
      new TextEncoder().encode(JSON.stringify(entry[1])).byteLength + 64;
    if (
      current.length > 0 &&
      (current.length >= QUEUE_BATCH_MAX_MESSAGES ||
        bytes + size > QUEUE_BATCH_MAX_BYTES)
    ) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
