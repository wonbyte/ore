// One Durable Object per Artifacts repository (named by the Artifacts
// repository name). It does two jobs that need per-repository state:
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

import type { CheckEvent } from "../events/check";
import { DurableObject } from "cloudflare:workers";
import type { PullRequestEvent } from "../events/pull";
import type { PushEvent } from "../events/push";

// What the outbox carries to the PUSH_EVENTS queue.
export type RepoEvent = PushEvent | PullRequestEvent | CheckEvent;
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
const MAX_BACKOFF_MS = 5 * 60 * 1000;

export class RepoObject extends DurableObject<Env> {
  readonly #minting = new Map<ArtifactsScope, Promise<TokenResult>>();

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
    const entries: Record<string, RepoEvent> = {};
    events.forEach((event, index) => {
      entries[`${base}${index.toString().padStart(6, "0")}`] = event;
    });
    // put() with an object writes at most 128 keys per call.
    const keys = Object.keys(entries);
    for (let offset = 0; offset < keys.length; offset += 128) {
      const slice: Record<string, RepoEvent> = {};
      for (const key of keys.slice(offset, offset + 128))
        slice[key] = entries[key] as RepoEvent;
      await this.ctx.storage.put(slice);
    }
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now());
    }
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
