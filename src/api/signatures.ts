// Verified commits: what a commit's signature says about who made it.
//
// A commit is verified when its SSH signature (git's gpg.format=ssh)
// checks out with one of a user's SSH keys on ore, a key that still
// counts (keyIsLive), and the commit's committer email is that user's
// verified address. Anything else signed is unverified, with the reason:
// the signature does not match the commit, no one on ore has the key,
// the key's owner was suspended or revoked their keys, the committer's
// address is not the key owner's, or the signature is OpenPGP or X.509,
// which ore does not check. Unsigned commits carry no verdict.
//
// Adding a public key proves nothing about holding its private half, so
// a verdict names the key's owner only when the commit is verified: the
// signature and the owner's own address then agree.
//
// What the commit's object says (the signature, its key, whether it
// verifies, or that the object cannot be read) never changes and is kept
// once read (src/git/rawcommit.ts reads the object). Whose the key is and
// whether the address is theirs can change, so they are looked up each
// time.

import type { CommitSignatureRecord, RepoRecord } from "../catalog/model";
import { readCommitObject } from "../git/rawcommit";
import { splitSignature, verifySshSignature } from "../git/sshsig";
import type { ApiContext } from "./handlers";
import { keyIsLive } from "./sshkeys";

export type VerificationReason =
  | "valid"
  | "bad_signature"
  | "unknown_key"
  | "inactive_key"
  | "email_mismatch"
  | "unsupported";

export interface Verification {
  readonly verified: boolean;
  readonly reason: VerificationReason;
  readonly format: "ssh" | "gpg" | "x509";
  // The login whose key signed it: only when it is verified.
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

// Commits read for their signature after a list is answered, at most,
// and how many at once.
const BACKGROUND_READS = 20;
const PARALLEL_READS = 4;
// How long a commit's page waits for its signature before answering
// without it (the read goes on after the answer), and how long any read
// may take.
const PAGE_WAIT_MS = 2500;
const READ_TIMEOUT_MS = 20_000;
// Kept records read at once.
const RECORD_READS = 25;

// Reads being made in this isolate, so two requests do not read one
// commit twice at once.
const reading = new Map<string, Promise<CommitSignatureRecord | null>>();

// Reads a commit's object and what its signature says, and keeps it;
// null when storage failed (nothing is kept, so it is tried again).
function inspect(
  context: ApiContext,
  repo: RepoRecord,
  commit: SignedCommitInfo,
): Promise<CommitSignatureRecord | null> {
  const key = `${repo.artifactsName}:${commit.hash}`;
  const running = reading.get(key);
  if (running !== undefined) return running;
  const read = (async (): Promise<CommitSignatureRecord | null> => {
    let raw;
    try {
      raw = await readCommitObject(
        repo,
        commit.hash,
        commit.parents,
        context,
        AbortSignal.timeout(READ_TIMEOUT_MS),
      );
    } catch (error) {
      context.logger.warn("signature.read_failed", {
        commit: commit.hash,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    let record: CommitSignatureRecord;
    if (raw.kind === "unreadable") record = { format: "unreadable" };
    else {
      const signed = splitSignature(raw.body);
      if (signed === null) record = { format: "none" };
      else if (signed.format !== "ssh") record = { format: signed.format };
      else {
        const check = await verifySshSignature(
          signed.signature,
          signed.payload,
        );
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
    }
    await context.catalog.putCommitSignature(repo, commit.hash, record);
    return record;
  })().finally(() => reading.delete(key));
  reading.set(key, read);
  return read;
}

async function kept(
  context: ApiContext,
  repo: RepoRecord,
  shas: readonly string[],
): Promise<Map<string, CommitSignatureRecord>> {
  const out = new Map<string, CommitSignatureRecord>();
  for (let at = 0; at < shas.length; at += RECORD_READS)
    for (const [sha, record] of await context.catalog.getCommitSignatures(
      repo,
      shas.slice(at, at + RECORD_READS),
    ))
      out.set(sha, record);
  return out;
}

interface Owner {
  readonly login: string;
  // Whether the key still counts: its owner is not suspended and did not
  // revoke it.
  readonly live: boolean;
  readonly email: string | null;
}

// Who a key belongs to, and their verified address, looked up once per
// request for each key.
class Owners {
  readonly #keys = new Map<string, Promise<Owner | null>>();
  constructor(private readonly context: ApiContext) {}

  of(digest: string): Promise<Owner | null> {
    let found = this.#keys.get(digest);
    if (found === undefined) {
      found = (async () => {
        const owner = await this.context.catalog.sshKeyOwner(digest);
        if (owner === null) return null;
        const [user, email] = await Promise.all([
          this.context.catalog.getUser(owner.login),
          this.context.catalog.getEmailSettings(owner.login),
        ]);
        if (user === null) return null;
        return {
          login: owner.login,
          live: keyIsLive(owner.key, user),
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
  if (record.format === "none" || record.format === "unreadable") return null;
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
  if (!owner.live) return { verified: false, reason: "inactive_key", ...key };
  if (
    owner.email === null ||
    owner.email.toLowerCase() !== committerEmail.trim().toLowerCase()
  )
    return { verified: false, reason: "email_mismatch", ...key };
  return { verified: true, reason: "valid", signer: owner.login, ...key };
}

function readLater(
  context: ApiContext,
  repo: RepoRecord,
  commits: readonly SignedCommitInfo[],
): void {
  if (commits.length === 0) return;
  context.ctx.waitUntil(
    (async () => {
      for (let at = 0; at < commits.length; at += PARALLEL_READS)
        await Promise.all(
          commits
            .slice(at, at + PARALLEL_READS)
            .map((commit) => inspect(context, repo, commit).catch(() => null)),
        );
    })(),
  );
}

// One commit's verdict, reading its object if it was never read: for a
// commit's own page. Null for an unsigned commit, one whose object
// cannot be read, or one whose read takes longer than the page waits
// (it is then kept for the next view).
export async function verifyCommit(
  context: ApiContext,
  repo: RepoRecord,
  commit: SignedCommitInfo,
): Promise<Verification | null> {
  try {
    let record = (await kept(context, repo, [commit.hash])).get(commit.hash);
    if (record === undefined) {
      const read = inspect(context, repo, commit);
      const waited = await Promise.race([
        read,
        new Promise<"late">((resolve) =>
          setTimeout(() => resolve("late"), PAGE_WAIT_MS),
        ),
      ]);
      if (waited === "late") {
        context.ctx.waitUntil(read.catch(() => null));
        return null;
      }
      if (waited === null) return null;
      record = waited;
    }
    return await verdict(new Owners(context), record, commit.committer.email);
  } catch (error) {
    context.logger.warn("signature.verdict_failed", {
      commit: commit.hash,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// The verdicts of a list's commits as far as they were read before; up
// to BACKGROUND_READS of the rest are read after the answer, for the next
// time the list is shown. A commit not yet read has none.
export async function verifyListed(
  context: ApiContext,
  repo: RepoRecord,
  commits: readonly SignedCommitInfo[],
): Promise<Map<string, Verification>> {
  const out = new Map<string, Verification>();
  if (commits.length === 0) return out;
  let records: Map<string, CommitSignatureRecord>;
  try {
    records = await kept(
      context,
      repo,
      commits.map((commit) => commit.hash),
    );
  } catch {
    return out;
  }
  const owners = new Owners(context);
  await Promise.all(
    commits.map(async (commit) => {
      const record = records.get(commit.hash);
      if (record === undefined) return;
      const found = await verdict(owners, record, commit.committer.email).catch(
        () => null,
      );
      if (found !== null) out.set(commit.hash, found);
    }),
  );
  readLater(
    context,
    repo,
    commits
      .filter((commit) => !records.has(commit.hash))
      .slice(0, BACKGROUND_READS),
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
