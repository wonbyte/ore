// Catalog records and their keys in stratadb.
//
// Keys carry a hash tag so that everything about one entity shares a
// slot and can be read and committed atomically:
//
//   {user:<login>}:profile        UserRecord
//   {user:<login>}:pats           string[] of token ids the user owns
//   {pat:<id>}                    PatRecord (looked up straight from a token)
//   {owner:<name>}                OwnerRecord: reserves the name for a user or an org
//   {owner:<name>}:repos          string[] of repository names under the owner
//   {org:<name>}:profile          OrgRecord
//   {org:<name>}:member:<login>   MembershipRecord
//   {repo:<owner>/<name>}:meta    RepoRecord
//   {repo:<owner>/<name>}:rules   BranchRules
//   {repo:<owner>/<name>}:collab:<login>  CollaboratorRecord
//   {repo:<owner>/<name>}:pushes  PushRecord[] (newest first, bounded)
//
// Values are JSON and stay far below stratadb's 64 KiB cap; the lists are
// bounded explicitly where they could grow with use.

import type { BranchRules, Role } from "../git/policy";
import type { PatRecord } from "../auth/pat";

export interface UserRecord {
  readonly login: string;
  readonly name: string;
  readonly email: string;
  readonly createdAt: string;
  // Site administrators may create users and act with admin role anywhere.
  readonly siteAdmin: boolean;
}

export interface OwnerRecord {
  readonly name: string;
  readonly kind: "user" | "org";
}

export interface OrgRecord {
  readonly name: string;
  readonly createdAt: string;
  readonly createdBy: string;
}

export type OrgRole = "member" | "admin";

export interface MembershipRecord {
  readonly login: string;
  readonly role: OrgRole;
}

export type Visibility = "public" | "private";

export interface RepoRecord {
  readonly owner: string;
  readonly name: string;
  readonly description: string;
  readonly visibility: Visibility;
  readonly defaultBranch: string;
  // The Artifacts repository that holds the objects, and its remote URL.
  // The name is derived from owner and name; the id and remote are copied
  // from Artifacts at creation so later calls need no extra lookup.
  readonly artifactsName: string;
  readonly artifactsId: string;
  readonly artifactsRemote: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastPushAt: string | null;
}

export interface CollaboratorRecord {
  readonly login: string;
  readonly role: Exclude<Role, "none">;
}

export interface PushRecord {
  readonly at: string;
  readonly by: string;
  readonly ref: string;
  readonly before: string;
  readonly after: string;
  readonly kind: "create" | "update" | "delete";
}

export const MAX_PUSH_RECORDS = 50;
export const MAX_REPOS_PER_OWNER = 1000;
export const MAX_PATS_PER_USER = 100;

export type { PatRecord, BranchRules };

export const keys = {
  userProfile: (login: string) => `{user:${login}}:profile`,
  userPats: (login: string) => `{user:${login}}:pats`,
  pat: (id: string) => `{pat:${id}}`,
  owner: (name: string) => `{owner:${name}}`,
  ownerRepos: (name: string) => `{owner:${name}}:repos`,
  orgProfile: (name: string) => `{org:${name}}:profile`,
  orgMember: (name: string, login: string) => `{org:${name}}:member:${login}`,
  repoMeta: (owner: string, name: string) => `{repo:${owner}/${name}}:meta`,
  repoRules: (owner: string, name: string) => `{repo:${owner}/${name}}:rules`,
  repoCollaborator: (owner: string, name: string, login: string) =>
    `{repo:${owner}/${name}}:collab:${login}`,
  repoPushes: (owner: string, name: string) => `{repo:${owner}/${name}}:pushes`,
} as const;

// Owner and repository names: letters, digits, dots, hyphens and
// underscores, starting with a letter or digit. The same rule Artifacts
// applies to its own names, so the derived Artifacts name is always valid.
// Two dashes in a row are refused so that "<owner>--<name>" is unambiguous.
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export function isValidName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    NAME_PATTERN.test(value) &&
    !value.includes("--") &&
    !value.endsWith(".git")
  );
}

// Logins are owner names in lower case, so that "Greg" and "greg" cannot be
// two different users.
export function isValidLogin(value: unknown): value is string {
  return isValidName(value) && value === value.toLowerCase();
}

export function artifactsRepoName(owner: string, name: string): string {
  return `${owner}--${name}`;
}
