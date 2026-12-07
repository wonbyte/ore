// Verified commits: what a commit's signature says about who made it.
//
// A commit is verified when its SSH signature (git's gpg.format=ssh)
// checks out with one of a user's SSH keys on ore, a key that still
// counts (keyIsLive), and the commit's committer email is that user's
// verified address. Anything else signed is unverified, with the reason:
// the signature does not match the commit, no one on ore has the key,
// the committer's address is not the key owner's, or the signature is
// OpenPGP or X.509, which ore does not check. Unsigned commits carry no
// verdict.
//
// What the commit's object says (the signature, its key, whether it
// verifies) never changes and is kept once read (src/git/rawcommit.ts
// reads the object). Whose the key is and whether the address is theirs
// can change, so they are looked up each time.

import type { CommitSignatureRecord, RepoRecord } from "../catalog/model";
import { readCommitObject } from "../git/rawcommit";
import { splitSignature, verifySshSignature } from "../git/sshsig";
import type { ApiContext } from "./handlers";
import { keyIsLive } from "./sshkeys";

export type VerificationReason =
  "valid" | "bad_signature" | "unknown_key" | "email_mismatch" | "unsupported";

export interface Verification {
  readonly verified: boolean;
  readonly reason: VerificationReason;
  readonly format: "ssh" | "gpg" | "x509";
  // The login whose key signed it, once the key is someone's.
  readonly signer?: string;
  readonly keyType?: string;
  readonly fingerprint?: string;
}

// What a list needs of each commit.
export interface SignedCommitInfo {
  readonly hash: string;
  readonly parents: readonly string[];
  readonly committer: { readonly email: string };
}

// Commits read for their signature after a list is answered, at most.
const BACKGROUND_READS = 50;
const PARALLEL_READS = 4;

// Reads a commit's object and what its signature says; null when the
// object could not be read (nothing is kept, so it is tried again).
async function inspect(
  context: ApiContext,
  repo: RepoRecord,
  commit: SignedCommitInfo,
): Promise<CommitSignatureRecord | null> {
  const body = await readCommitObject(
    repo,
    commit.hash,
    commit.parents,
    context,
  );
  if (body === null) return null;
  const signed = splitSignature(body);
  let record: CommitSignatureRecord;
  if (signed === null) record = { format: "none" };
  else if (signed.format !== "ssh") record = { format: signed.format };
  else {
    const check = await verifySshSignature(signed.signature, signed.payload);
    record =
      check === null
        ? { format: "ssh", valid: false }
        : {
            format: "ssh",
            valid: check.valid,
            keyType: check.keyType,
            digest: check.digest,
            fingerprint: check.fingerprint,
          };
  }
  await context.catalog.putCommitSignature(repo, commit.hash, record);
  return record;
}

// Who a key belongs to, and their verified address, looked up once per
// request for each key.
class Owners {
  readonly #keys = new Map<
    string,
    Promise<{ login: string; email: string | null } | null>
  >();
  constructor(private readonly context: ApiContext) {}

  of(digest: string) {
    let found = this.#keys.get(digest);
    if (found === undefined) {
      found = (async () => {
        const owner = await this.context.catalog.sshKeyOwner(digest);
        if (owner === null) return null;
        const [user, email] = await Promise.all([
          this.context.catalog.getUser(owner.login),
          this.context.catalog.getEmailSettings(owner.login),
        ]);
        if (user === null || !keyIsLive(owner.key, user)) return null;
        return {
          login: owner.login,
          email:
            email.address !== null && email.verifiedAt !== null
              ? email.address
              : null,
        };
      })();
      this.#keys.set(digest, found);
    }
    return found;
  }
}

async function verdict(
  owners: Owners,
  record: CommitSignatureRecord,
  committerEmail: string,
): Promise<Verification | null> {
  if (record.format === "none") return null;
  if (record.format !== "ssh")
    return { verified: false, reason: "unsupported", format: record.format };
  const key = {
    format: "ssh" as const,
    ...(record.keyType !== undefined ? { keyType: record.keyType } : {}),
    ...(record.fingerprint !== undefined
      ? { fingerprint: record.fingerprint }
      : {}),
  };
  if (record.valid !== true || record.digest === undefined)
    return { verified: false, reason: "bad_signature", ...key };
  const owner = await owners.of(record.digest);
  if (owner === null) return { verified: false, reason: "unknown_key", ...key };
  const matches =
    owner.email !== null &&
    owner.email.toLowerCase() === committerEmail.trim().toLowerCase();
  return {
    verified: matches,
    reason: matches ? "valid" : "email_mismatch",
    signer: owner.login,
    ...key,
  };
}

// One commit's verdict, reading its object if it was never read: for a
// commit's own page. Null for an unsigned commit or one whose object
// could not be read.
export async function verifyCommit(
  context: ApiContext,
  repo: RepoRecord,
  commit: SignedCommitInfo,
): Promise<Verification | null> {
  try {
    const kept = await context.catalog.getCommitSignatures(repo, [commit.hash]);
    const record =
      kept.get(commit.hash) ?? (await inspect(context, repo, commit));
    if (record === null) return null;
    return await verdict(new Owners(context), record, commit.committer.email);
  } catch (error) {
    context.logger.warn("signature.read_failed", {
      commit: commit.hash,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// The verdicts of a list's commits as far as they were read before; the
// rest are read after the answer (a bounded number), for the next time
// the list is shown. A commit not yet read has none.
export async function verifyListed(
  context: ApiContext,
  repo: RepoRecord,
  commits: readonly SignedCommitInfo[],
): Promise<Map<string, Verification>> {
  const out = new Map<string, Verification>();
  if (commits.length === 0) return out;
  let kept: Map<string, CommitSignatureRecord>;
  try {
    kept = await context.catalog.getCommitSignatures(
      repo,
      commits.map((commit) => commit.hash),
    );
  } catch {
    return out;
  }
  const owners = new Owners(context);
  await Promise.all(
    commits.map(async (commit) => {
      const record = kept.get(commit.hash);
      if (record === undefined) return;
      const found = await verdict(owners, record, commit.committer.email).catch(
        () => null,
      );
      if (found !== null) out.set(commit.hash, found);
    }),
  );
  const unread = commits
    .filter((commit) => !kept.has(commit.hash))
    .slice(0, BACKGROUND_READS);
  if (unread.length > 0)
    context.ctx.waitUntil(
      (async () => {
        for (let at = 0; at < unread.length; at += PARALLEL_READS)
          await Promise.all(
            unread
              .slice(at, at + PARALLEL_READS)
              .map((commit) =>
                inspect(context, repo, commit).catch(() => null),
              ),
          );
      })(),
    );
  return out;
}

// A list's commits, each with its verdict when it has one.
export async function withVerifications<T extends SignedCommitInfo>(
  context: ApiContext,
  repo: RepoRecord,
  commits: readonly T[],
): Promise<(T & { verification?: Verification })[]> {
  const found = await verifyListed(context, repo, commits);
  return commits.map((commit) => {
    const verification = found.get(commit.hash);
    return verification === undefined ? commit : { ...commit, verification };
  });
}
