// One Durable Object per Artifacts repository, holding the short-lived
// tokens the proxy presents upstream. Without it every clone would mint a
// token (an Artifacts operation that is billed and rate limited); with it,
// a repository mints one read and one write token per TTL, whatever the
// traffic. The object is single-threaded, so two requests that arrive
// together still produce one mint.
//
// Tokens are stored in the object's SQLite-backed storage, not in memory
// alone, so an eviction does not cost a mint either. A token is renewed
// when less than a fifth of its life remains, which keeps a request from
// ever carrying a token that expires mid-transfer.

import { DurableObject } from "cloudflare:workers";

export type ArtifactsScope = "read" | "write";

interface CachedToken {
  readonly plaintext: string;
  // Unix milliseconds.
  readonly expiresAt: number;
}

const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 31_536_000;

export class RepoTokenCache extends DurableObject<Env> {
  // Returns a token for the named Artifacts repository with at least a
  // fifth of its TTL remaining, minting one when needed.
  async getToken(
    artifactsName: string,
    scope: ArtifactsScope,
  ): Promise<string> {
    const ttl = this.#ttlSeconds();
    const key = `token:${scope}`;
    const cached = await this.ctx.storage.get<CachedToken>(key);
    const now = Date.now();
    if (cached !== undefined && cached.expiresAt - now > (ttl * 1000) / 5) {
      return cached.plaintext;
    }
    using repo = await this.env.ARTIFACTS.get(artifactsName);
    const minted = await repo.createToken(scope, ttl);
    const expiresAt = Date.parse(minted.expiresAt);
    await this.ctx.storage.put<CachedToken>(key, {
      plaintext: minted.plaintext,
      expiresAt: Number.isNaN(expiresAt) ? now + ttl * 1000 : expiresAt,
    });
    return minted.plaintext;
  }

  // Forgets the cached tokens, for example after the repository is deleted
  // or its access is being revoked. The tokens themselves are revoked by
  // the caller through the Artifacts binding.
  async clear(): Promise<void> {
    await this.ctx.storage.deleteAll();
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
