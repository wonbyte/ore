// Code owners of a pull request's changes: the base branch's CODEOWNERS
// file (src/git/codeowners.ts) applied to the files the head changed
// since it forked. The pull request's files list shows each file's
// owners, and a branch rule with requireCodeOwnerReview blocks the merge
// until every owned file has an approval from one of its owners.

import { artifactsErrorCode } from "../artifacts/errors";
import type { Catalog } from "../catalog/catalog";
import { diffTrees, type FileChange } from "../git/diff";
import {
  CODEOWNERS_PATHS,
  MAX_CODEOWNERS_BYTES,
  ownersOf,
  parseCodeOwners,
  unapprovedFiles,
  type CodeOwners,
  type CodeOwnersError,
  type OwnedFile,
} from "../git/codeowners";

export type OwnersFile =
  | {
      readonly kind: "found";
      readonly path: string;
      readonly codeOwners: CodeOwners;
    }
  | { readonly kind: "too_large"; readonly path: string }
  | { readonly kind: "none" };

// The CODEOWNERS file at a commit: the first of its places that exists.
export async function readCodeOwners(
  artifacts: ArtifactsRepo,
  commit: string,
): Promise<OwnersFile> {
  for (const path of CODEOWNERS_PATHS) {
    let file: Awaited<ReturnType<ArtifactsRepo["readFile"]>>;
    try {
      file = await artifacts.readFile({ ref: commit, path });
    } catch (error) {
      // A file too large for storage to hand over is over our limit too.
      if (artifactsErrorCode(error) === "MEMORY_LIMIT")
        return { kind: "too_large", path };
      throw error;
    }
    if (file === null) continue;
    if (file.size > MAX_CODEOWNERS_BYTES) return { kind: "too_large", path };
    return {
      kind: "found",
      path,
      codeOwners: parseCodeOwners(await file.text()),
    };
  }
  return { kind: "none" };
}

// What the files list says of the CODEOWNERS file it used.
export function ownersFileView(file: OwnersFile): {
  readonly path: string | null;
  readonly errors: readonly CodeOwnersError[];
} {
  if (file.kind === "none") return { path: null, errors: [] };
  if (file.kind === "too_large")
    return {
      path: file.path,
      errors: [
        {
          line: 0,
          message: `larger than ${MAX_CODEOWNERS_BYTES} bytes; not read`,
        },
      ],
    };
  return { path: file.path, errors: file.codeOwners.errors };
}

export function ownersOfFile(
  file: OwnersFile,
  path: string,
): readonly string[] {
  return file.kind === "found" ? ownersOf(file.codeOwners, path) : [];
}

// The files the head changed since `mergeBase` (a "three-dot" diff), with
// their owners. Null when the changes are too many to list in full.
export async function ownedChanges(
  artifacts: ArtifactsRepo,
  file: OwnersFile,
  mergeBaseTree: string | null,
  headTree: string,
): Promise<OwnedFile[] | null> {
  const diff = await diffTrees(artifacts, mergeBaseTree, headTree);
  if (diff.truncated) return null;
  return diff.files.map((change: FileChange) => ({
    path: change.path,
    owners: ownersOfFile(file, change.path),
  }));
}

// Distinct owners looked up as organisations, at most.
export const MAX_OWNER_LOOKUPS = 100;

// The logins an owner stands for besides itself: an organisation's
// members, or those of a team ("org/team") who are still in its
// organisation.
async function ownerMembers(
  catalog: Catalog,
  owner: string,
): Promise<Set<string>> {
  const slash = owner.indexOf("/");
  if (slash === -1) {
    // A user named by a name it was renamed to stands for its login.
    const [members, user] = await Promise.all([
      catalog.getMembers(owner),
      catalog.findUser(owner),
    ]);
    const logins = new Set(Object.keys(members));
    if (user !== null && user.login !== owner) logins.add(user.login);
    return logins;
  }
  const org = owner.slice(0, slash);
  const [team, members] = await Promise.all([
    catalog.getTeam(org, owner.slice(slash + 1)),
    catalog.getMembers(org),
  ]);
  return new Set(
    (team?.members ?? []).filter((login) => members[login] !== undefined),
  );
}

// The owned files no owner has approved, or why that is unknown.
// `approvers` are the logins whose approval of the head counts.
export async function codeOwnerGaps(
  catalog: Catalog,
  file: OwnersFile,
  changes: readonly OwnedFile[] | null,
  approvers: readonly string[],
): Promise<
  { readonly unapproved: readonly OwnedFile[] } | { readonly unchecked: string }
> {
  if (file.kind === "too_large")
    return {
      unchecked: `${file.path} is larger than ${MAX_CODEOWNERS_BYTES} bytes`,
    };
  if (changes === null)
    return { unchecked: "too many files changed to check their owners" };
  if (file.kind === "none") return { unapproved: [] };
  const approved = new Set(approvers);
  // Owners who did not approve themselves may be organisations whose
  // members did.
  const candidates = [
    ...new Set(
      changes.flatMap((change) =>
        change.owners.some((owner) => approved.has(owner)) ? [] : change.owners,
      ),
    ),
  ];
  if (approved.size === 0)
    return { unapproved: unapprovedFiles(changes, approved, new Map()) };
  if (candidates.length > MAX_OWNER_LOOKUPS)
    return {
      unchecked: `the changed files have more than ${MAX_OWNER_LOOKUPS} owners`,
    };
  const members = new Map<string, ReadonlySet<string>>();
  // A few lookups at a time, as for other catalog reads per request.
  for (let at = 0; at < candidates.length; at += 8)
    await Promise.all(
      candidates.slice(at, at + 8).map(async (owner) => {
        const found = await ownerMembers(catalog, owner);
        if (found.size > 0) members.set(owner, found);
      }),
    );
  return { unapproved: unapprovedFiles(changes, approved, members) };
}
