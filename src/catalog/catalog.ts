// The catalog: every read and write of users, tokens, owners, repositories
// and permissions, on top of the stratadb client. Each method is a small,
// self-contained unit of work; multi-key changes inside one entity use a
// transaction, and changes that span entities (a repository and its
// owner's list) are ordered so that a crash between them leaves a state the
// next request can repair.

import { HttpError } from "../errors";
import type { BranchRules, Role } from "../git/policy";
import { isValidBranchPattern } from "../git/refs";
import type { PatRecord } from "../auth/pat";
import {
  keys,
  MAX_PATS_PER_USER,
  MAX_PUSH_RECORDS,
  MAX_REPOS_PER_OWNER,
  type CollaboratorRecord,
  type MembershipRecord,
  type OrgRecord,
  type OrgRole,
  type OwnerRecord,
  type PushRecord,
  type RepoRecord,
  type UserRecord,
} from "./model";
import {
  StrataClient,
  StrataConflict,
  withRetry,
  type Versioned,
} from "./stratadb";

const RETRIES = 5;

function parse<T>(raw: Versioned<string> | null): Versioned<T> | null {
  if (raw === null) return null;
  return { value: JSON.parse(raw.value) as T, version: raw.version };
}

export class Catalog {
  readonly #db: StrataClient;

  constructor(db: StrataClient) {
    this.#db = db;
  }

  // ---- users and owners -------------------------------------------------

  async getUser(login: string): Promise<UserRecord | null> {
    return (
      parse<UserRecord>(await this.#db.get(keys.userProfile(login)))?.value ??
      null
    );
  }

  async getOwner(name: string): Promise<OwnerRecord | null> {
    return (
      parse<OwnerRecord>(await this.#db.get(keys.owner(name)))?.value ?? null
    );
  }

  // Reserves the owner name first: that key is the uniqueness guard shared
  // by users and organisations. If the profile write then fails, the name
  // is reserved for a user that does not exist; createUser with the same
  // login completes it, because the profile is written create-only too.
  async createUser(user: UserRecord): Promise<void> {
    await this.#reserveOwner({ name: user.login, kind: "user" });
    try {
      await this.#db.put(keys.userProfile(user.login), JSON.stringify(user), {
        create: true,
      });
    } catch (error) {
      if (error instanceof StrataConflict)
        throw new HttpError("conflict", `user ${user.login} already exists`);
      throw error;
    }
  }

  async #reserveOwner(owner: OwnerRecord): Promise<void> {
    try {
      await this.#db.put(keys.owner(owner.name), JSON.stringify(owner), {
        create: true,
      });
    } catch (error) {
      if (!(error instanceof StrataConflict)) throw error;
      const existing = await this.getOwner(owner.name);
      if (existing === null || existing.kind !== owner.kind) {
        throw new HttpError("conflict", `the name ${owner.name} is taken`);
      }
      // Same kind: a previous attempt reserved it; carry on and let the
      // profile's create-only write decide.
    }
  }

  // ---- personal access tokens ------------------------------------------

  async getPat(id: string): Promise<PatRecord | null> {
    return parse<PatRecord>(await this.#db.get(keys.pat(id)))?.value ?? null;
  }

  // A token record and its user's list live in different slots, so they
  // cannot share a transaction. The list is updated first: a crash after
  // that leaves an id with no record, which listPats filters out and which
  // can never authenticate. The reverse order could leave a working token
  // the user cannot see or delete.
  async createPat(record: PatRecord): Promise<void> {
    await withRetry(RETRIES, async () => {
      const list = parse<string[]>(
        await this.#db.get(keys.userPats(record.login)),
      );
      const ids = list?.value ?? [];
      if (ids.length >= MAX_PATS_PER_USER) {
        throw new HttpError(
          "unprocessable",
          `a user may hold at most ${MAX_PATS_PER_USER} tokens`,
        );
      }
      if (ids.includes(record.id))
        throw new HttpError("conflict", "token id already in use");
      await this.#db.put(
        keys.userPats(record.login),
        JSON.stringify([...ids, record.id]),
        list === null ? { create: true } : { ifMatch: list.version },
      );
    });
    try {
      await this.#db.put(keys.pat(record.id), JSON.stringify(record), {
        create: true,
      });
    } catch (error) {
      if (error instanceof StrataConflict)
        throw new HttpError("conflict", "token id already in use");
      throw error;
    }
  }

  async listPats(login: string): Promise<PatRecord[]> {
    const ids =
      parse<string[]>(await this.#db.get(keys.userPats(login)))?.value ?? [];
    const records = await Promise.all(ids.map((id) => this.getPat(id)));
    return records.filter((record): record is PatRecord => record !== null);
  }

  // The record goes first, so the token stops working before anything
  // else happens; the list is then trimmed, retrying on conflict.
  async deletePat(login: string, id: string): Promise<boolean> {
    const pat = parse<PatRecord>(await this.#db.get(keys.pat(id)));
    if (pat === null || pat.value.login !== login) return false;
    try {
      await this.#db.delete(keys.pat(id), { ifMatch: pat.version });
    } catch (error) {
      if (error instanceof StrataConflict) return false;
      throw error;
    }
    await withRetry(RETRIES, async () => {
      const list = parse<string[]>(await this.#db.get(keys.userPats(login)));
      if (list === null) return;
      const ids = list.value.filter((candidate) => candidate !== id);
      if (ids.length === list.value.length) return;
      await this.#db.put(keys.userPats(login), JSON.stringify(ids), {
        ifMatch: list.version,
      });
    });
    return true;
  }

  // ---- organisations ---------------------------------------------------

  async getOrg(name: string): Promise<OrgRecord | null> {
    return (
      parse<OrgRecord>(await this.#db.get(keys.orgProfile(name)))?.value ?? null
    );
  }

  async createOrg(org: OrgRecord): Promise<void> {
    await this.#reserveOwner({ name: org.name, kind: "org" });
    try {
      await this.#db.commit(
        [
          { key: keys.orgProfile(org.name), version: null },
          { key: keys.orgMember(org.name, org.createdBy), version: null },
        ],
        [
          { key: keys.orgProfile(org.name), value: JSON.stringify(org) },
          {
            key: keys.orgMember(org.name, org.createdBy),
            value: JSON.stringify({
              login: org.createdBy,
              role: "admin",
            } satisfies MembershipRecord),
          },
        ],
      );
    } catch (error) {
      if (error instanceof StrataConflict)
        throw new HttpError(
          "conflict",
          `organisation ${org.name} already exists`,
        );
      throw error;
    }
  }

  async getMembership(
    org: string,
    login: string,
  ): Promise<MembershipRecord | null> {
    return (
      parse<MembershipRecord>(await this.#db.get(keys.orgMember(org, login)))
        ?.value ?? null
    );
  }

  async setMembership(
    org: string,
    login: string,
    role: OrgRole,
  ): Promise<void> {
    await this.#db.put(
      keys.orgMember(org, login),
      JSON.stringify({ login, role } satisfies MembershipRecord),
    );
  }

  async removeMembership(org: string, login: string): Promise<void> {
    await this.#db.delete(keys.orgMember(org, login));
  }

  // ---- repositories ----------------------------------------------------

  async getRepo(owner: string, name: string): Promise<RepoRecord | null> {
    return (
      parse<RepoRecord>(await this.#db.get(keys.repoMeta(owner, name)))
        ?.value ?? null
    );
  }

  // The owner's list is updated after the record exists. If the Worker dies
  // between the two, the repository is reachable by name but missing from
  // the listing; the next createRepo for the same name answers 409 and the
  // listing can be repaired by `addToOwnerList` being idempotent.
  async createRepo(repo: RepoRecord): Promise<void> {
    try {
      await this.#db.put(
        keys.repoMeta(repo.owner, repo.name),
        JSON.stringify(repo),
        { create: true },
      );
    } catch (error) {
      if (error instanceof StrataConflict)
        throw new HttpError(
          "conflict",
          `repository ${repo.owner}/${repo.name} already exists`,
        );
      throw error;
    }
    await this.#updateOwnerList(repo.owner, (names) =>
      names.includes(repo.name) ? names : [...names, repo.name],
    );
  }

  async updateRepo(
    owner: string,
    name: string,
    change: (current: RepoRecord) => RepoRecord,
  ): Promise<RepoRecord> {
    return withRetry(RETRIES, async () => {
      const current = parse<RepoRecord>(
        await this.#db.get(keys.repoMeta(owner, name)),
      );
      if (current === null)
        throw new HttpError("not_found", "repository not found");
      const next = {
        ...change(current.value),
        updatedAt: new Date().toISOString(),
      };
      await this.#db.put(keys.repoMeta(owner, name), JSON.stringify(next), {
        ifMatch: current.version,
      });
      return next;
    });
  }

  async deleteRepo(owner: string, name: string): Promise<void> {
    await this.#db.delete(keys.repoMeta(owner, name));
    await this.#db.delete(keys.repoRules(owner, name));
    await this.#db.delete(keys.repoPushes(owner, name));
    await this.#updateOwnerList(owner, (names) =>
      names.filter((candidate) => candidate !== name),
    );
  }

  async listRepos(owner: string): Promise<string[]> {
    return (
      parse<string[]>(await this.#db.get(keys.ownerRepos(owner)))?.value ?? []
    );
  }

  async #updateOwnerList(
    owner: string,
    change: (names: string[]) => string[],
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const current = parse<string[]>(
        await this.#db.get(keys.ownerRepos(owner)),
      );
      const next = change(current?.value ?? []);
      if (next.length > MAX_REPOS_PER_OWNER) {
        throw new HttpError(
          "unprocessable",
          `an owner may hold at most ${MAX_REPOS_PER_OWNER} repositories`,
        );
      }
      await this.#db.put(
        keys.ownerRepos(owner),
        JSON.stringify(next),
        current === null ? { create: true } : { ifMatch: current.version },
      );
    });
  }

  // ---- permissions -----------------------------------------------------

  async getBranchRules(owner: string, name: string): Promise<BranchRules> {
    return (
      parse<BranchRules>(await this.#db.get(keys.repoRules(owner, name)))
        ?.value ?? { rules: [] }
    );
  }

  async setBranchRules(
    owner: string,
    name: string,
    rules: BranchRules,
  ): Promise<void> {
    for (const rule of rules.rules) {
      if (!isValidBranchPattern(rule.pattern)) {
        throw new HttpError(
          "unprocessable",
          `invalid branch pattern "${rule.pattern}"`,
        );
      }
    }
    await this.#db.put(keys.repoRules(owner, name), JSON.stringify(rules));
  }

  async getCollaborator(
    owner: string,
    name: string,
    login: string,
  ): Promise<CollaboratorRecord | null> {
    return (
      parse<CollaboratorRecord>(
        await this.#db.get(keys.repoCollaborator(owner, name, login)),
      )?.value ?? null
    );
  }

  async setCollaborator(
    owner: string,
    name: string,
    record: CollaboratorRecord,
  ): Promise<void> {
    await this.#db.put(
      keys.repoCollaborator(owner, name, record.login),
      JSON.stringify(record),
    );
  }

  async removeCollaborator(
    owner: string,
    name: string,
    login: string,
  ): Promise<void> {
    await this.#db.delete(keys.repoCollaborator(owner, name, login));
  }

  // Resolves what a user may do with a repository, from the strongest
  // source to the weakest: site admin, owner, organisation membership,
  // explicit collaboration, public visibility.
  async resolveRole(repo: RepoRecord, user: UserRecord | null): Promise<Role> {
    if (user === null) return repo.visibility === "public" ? "read" : "none";
    if (user.siteAdmin || repo.owner === user.login) return "admin";
    const owner = await this.getOwner(repo.owner);
    if (owner?.kind === "org") {
      const membership = await this.getMembership(repo.owner, user.login);
      if (membership?.role === "admin") return "admin";
      if (membership?.role === "member") {
        const collaborator = await this.getCollaborator(
          repo.owner,
          repo.name,
          user.login,
        );
        return collaborator?.role ?? "write";
      }
    }
    const collaborator = await this.getCollaborator(
      repo.owner,
      repo.name,
      user.login,
    );
    if (collaborator !== null) return collaborator.role;
    return repo.visibility === "public" ? "read" : "none";
  }

  // ---- push history ----------------------------------------------------

  async recordPushes(
    owner: string,
    name: string,
    pushes: readonly PushRecord[],
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const current = parse<PushRecord[]>(
        await this.#db.get(keys.repoPushes(owner, name)),
      );
      const next = [...pushes, ...(current?.value ?? [])].slice(
        0,
        MAX_PUSH_RECORDS,
      );
      await this.#db.put(
        keys.repoPushes(owner, name),
        JSON.stringify(next),
        current === null ? { create: true } : { ifMatch: current.version },
      );
    });
  }

  async listPushes(owner: string, name: string): Promise<PushRecord[]> {
    return (
      parse<PushRecord[]>(await this.#db.get(keys.repoPushes(owner, name)))
        ?.value ?? []
    );
  }
}
