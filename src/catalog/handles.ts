// The names renamed users go by, for what ore shows. Records name a user
// by its login (its id, UserRecord.login); a user that was renamed goes by
// its handle, and the API answers with that. The map holds only renamed
// users, so it is empty, and costs nothing, until someone is renamed.
//
// It is global data, the same for every request, kept per isolate and
// read again from the catalog at most every HANDLES_TTL_MS
// (refreshHandles, at the start of each request, queue batch and cron
// run). A rename in another isolate shows here within that time. Only
// what is shown depends on it: names people type are resolved from the
// catalog itself (Catalog.findUser).

export const HANDLES_TTL_MS = 30_000;

// id -> handle, for the users whose handle differs from their login.
export type Handles = Readonly<Record<string, string>>;

let current: { readonly map: Handles; readonly at: number } = {
  map: Object.create(null) as Handles,
  at: Number.NEGATIVE_INFINITY,
};

// The name to show for a login read from a record.
export function shown(login: string): string {
  return Object.hasOwn(current.map, login)
    ? (current.map[login] ?? login)
    : login;
}

export function anyRenamed(): boolean {
  for (const _ in current.map) return true;
  return false;
}

// Reads the map again when the copy here is older than HANDLES_TTL_MS.
// Never throws: a failed read keeps the copy it has and is tried again on
// the next call.
export async function refreshHandles(
  load: () => Promise<Handles>,
  now: number = Date.now(),
): Promise<void> {
  if (now - current.at < HANDLES_TTL_MS) return;
  try {
    setHandles(await load(), now);
  } catch {
    // Kept as it was.
  }
}

// Replaces the map, as read from the catalog or just written by a rename.
export function setHandles(map: Handles, now: number = Date.now()): void {
  const copy = Object.create(null) as Record<string, string>;
  for (const [login, handle] of Object.entries(map))
    if (typeof handle === "string" && handle !== login) copy[login] = handle;
  current = { map: copy, at: now };
}

// The keys of API answers whose values name users: a string, or a list of
// strings. Values that are a renamed user's login become its handle.
const USER_KEYS = new Set([
  "login",
  "author",
  "authorOwner",
  "by",
  "owner",
  "actor",
  "user",
  "createdBy",
  "updatedBy",
  "closedBy",
  "mergedBy",
  "resolvedBy",
  "dismissedBy",
  "requestedBy",
  "startedBy",
  "addedBy",
  "invitedBy",
  "assignees",
  "reviewers",
  "requestedReviewers",
  "approvedBy",
  "mentions",
]);

// A JSON.stringify replacer that shows handles, or undefined when no one
// was renamed (JSON.stringify then does no extra work).
export function handlesReplacer():
  ((this: unknown, key: string, value: unknown) => unknown) | undefined {
  if (!anyRenamed()) return undefined;
  return function (key, value) {
    if (!USER_KEYS.has(key)) return value;
    if (typeof value === "string") return shown(value);
    if (Array.isArray(value))
      return value.map((entry) =>
        typeof entry === "string" ? shown(entry) : entry,
      );
    return value;
  };
}
