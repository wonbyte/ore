// Gists: a user's snippets of text, one or more files each, to share by
// address. A public gist is listed on its owner's gists; a secret one is
// listed only to its owner, but anyone with its address can read it (its
// id is random, so the address cannot be guessed). Only the owner changes
// or deletes a gist, with a token that writes.
//
// Every save is a new version; the last GIST_REVISIONS versions' files are
// kept and can be read back (?version=). A save may name the version it
// was made from, and one made from an older version is refused (409), so
// two edits never overwrite each other unawares.
//
//   GET    /api/users/:login/gists            { gists }: public ones, or all for their owner
//   GET    /api/user/gists                    { gists }: the caller's, public and secret
//   POST   /api/gists                         { description?, public?, files } -> 201 the gist
//   GET    /api/gists/:login/:id[?version=]   the gist (at that version)
//   PATCH  /api/gists/:login/:id              { description?, public?, files?, version? } -> the gist
//   DELETE /api/gists/:login/:id              204
//   GET    /api/gists/:login/:id/raw/:file[?version=]  the file's text
//
// Records: src/catalog/model.ts (GistEntry, GistRecord, GistRevision);
// writes: catalog.writeGist, one transaction per change.

import {
  MAX_GIST_BYTES,
  MAX_GIST_DESCRIPTION,
  MAX_GIST_FILE_NAME,
  MAX_GIST_FILES,
  MAX_GIST_STORED_BYTES,
} from "../catalog/limits";
import type { GistEntry, GistFile, GistRecord } from "../catalog/model";
import { byteLength } from "../catalog/stratadb";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import {
  callerOf,
  loginParam,
  param,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";

export const GIST_NOT_FOUND = "gist not found";
export const GIST_STALE = "the gist changed since it was opened";
// 20 lower-case hex digits: 80 random bits.
export const GIST_ID = /^[0-9a-f]{20}$/;
// The largest request body: every file's text with JSON's escapes.
const MAX_BODY = 6 * MAX_GIST_BYTES + 8192;

export function newGistId(): string {
  return [...crypto.getRandomValues(new Uint8Array(10))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function entryView(owner: string, entry: GistEntry) {
  return { owner, ...entry };
}

function gistView(
  gist: GistRecord,
  at?: { version: number; description: string; files: readonly GistFile[] },
) {
  const files = at?.files ?? gist.files;
  return {
    id: gist.id,
    owner: gist.owner,
    description: at?.description ?? gist.description,
    public: gist.public,
    files: files.map((file) => ({
      name: file.name,
      content: file.content,
      size: byteLength(file.content),
    })),
    version: at?.version ?? gist.version,
    latest: gist.version,
    createdAt: gist.createdAt,
    updatedAt: gist.updatedAt,
    // Newest first.
    history: [...gist.history].reverse(),
  };
}

// A caller who may change gists: signed in with a token that writes.
async function writer(context: ApiContext): Promise<string> {
  const principal = await requirePrincipal(context);
  if (principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token cannot change gists");
  return principal.user.login;
}

async function readObject(
  context: ApiContext,
): Promise<Record<string, unknown>> {
  const raw = await readJson<unknown>(context.request, MAX_BODY);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new HttpError("unprocessable", "body must be a JSON object");
  return raw as Record<string, unknown>;
}

export function parseDescription(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string")
    throw new HttpError("unprocessable", "description must be a string");
  const description = value.trim();
  if (
    [...description].length > MAX_GIST_DESCRIPTION ||
    /[\u0000-\u001f\u007f]/.test(description)
  )
    throw new HttpError(
      "unprocessable",
      `description must be at most ${MAX_GIST_DESCRIPTION} characters, on one line`,
    );
  return description;
}

// A file name: one line of at most MAX_GIST_FILE_NAME characters, with no
// slash or backslash (a gist has no directories), and not "." or "..".
export function isGistFileName(name: string): boolean {
  return (
    name.length > 0 &&
    [...name].length <= MAX_GIST_FILE_NAME &&
    name === name.trim() &&
    name !== "." &&
    name !== ".." &&
    !/[/\\\u0000-\u001f\u007f]/.test(name)
  );
}

// The files of a save: 1 to MAX_GIST_FILES, each with a name used once
// (ignoring case) and text that is not blank, all of it within the size
// limits as typed and as stored.
export function parseFiles(value: unknown): GistFile[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new HttpError("unprocessable", "a gist needs at least one file");
  if (value.length > MAX_GIST_FILES)
    throw new HttpError(
      "unprocessable",
      `a gist holds at most ${MAX_GIST_FILES} files`,
    );
  const seen = new Set<string>();
  const files = value.map((item: unknown): GistFile => {
    if (typeof item !== "object" || item === null)
      throw new HttpError("unprocessable", "each file is { name, content }");
    const { name, content } = item as Record<string, unknown>;
    if (typeof name !== "string" || !isGistFileName(name.trim()))
      throw new HttpError(
        "unprocessable",
        `a file name must be at most ${MAX_GIST_FILE_NAME} characters, on one line, without / or \\`,
      );
    const trimmed = name.trim();
    const folded = trimmed.toLowerCase();
    if (seen.has(folded))
      throw new HttpError(
        "unprocessable",
        `two files are named ${JSON.stringify(trimmed)}`,
      );
    seen.add(folded);
    if (typeof content !== "string" || content.trim() === "")
      throw new HttpError(
        "unprocessable",
        `${JSON.stringify(trimmed)} has no text`,
      );
    return { name: trimmed, content: content.replace(/\r\n?/g, "\n") };
  });
  const typed = files.reduce((sum, file) => sum + byteLength(file.content), 0);
  if (
    typed > MAX_GIST_BYTES ||
    byteLength(JSON.stringify(files)) > MAX_GIST_STORED_BYTES
  )
    throw new HttpError(
      "unprocessable",
      `a gist's files must be at most ${MAX_GIST_BYTES / 1024} KiB together (less with many quotes, backslashes or control characters)`,
    );
  return files;
}

function parsePublic(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean")
    throw new HttpError("unprocessable", "public must be true or false");
  return value;
}

// The gist a path names, or 404.
async function loadGist(context: ApiContext): Promise<GistRecord> {
  const login = await loginParam(context);
  const id = param(context, "id");
  if (!GIST_ID.test(id)) throw new HttpError("not_found", GIST_NOT_FOUND);
  const gist = await context.catalog.getGist(login, id);
  if (gist === null) throw new HttpError("not_found", GIST_NOT_FOUND);
  return gist;
}

// The gist as of ?version=, which must be one still kept.
async function atVersion(context: ApiContext, gist: GistRecord) {
  const raw = context.url.searchParams.get("version");
  if (raw === null) return undefined;
  const version = /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : NaN;
  if (Number.isNaN(version) || version > gist.version)
    throw new HttpError("not_found", "no such version of this gist");
  if (version === gist.version) return undefined;
  const revision = await context.catalog.getGistRevision(
    gist.owner,
    gist.id,
    version,
  );
  if (revision === null)
    throw new HttpError("not_found", "that version is no longer kept");
  return { version, ...revision };
}

export const listUserGists: ApiHandler = async (context) => {
  const login = await loginParam(context);
  const [user, caller] = await Promise.all([
    context.catalog.getUser(login),
    callerOf(context),
  ]);
  if (user === null) throw new HttpError("not_found", "user not found");
  const own = caller?.user.login === login;
  const gists = (await context.catalog.getGists(login)).filter(
    (entry) => own || entry.public,
  );
  return json({ gists: gists.map((entry) => entryView(login, entry)) });
};

export const listMyGists: ApiHandler = async (context) => {
  const { user } = await requirePrincipal(context);
  const gists = await context.catalog.getGists(user.login);
  return json({ gists: gists.map((entry) => entryView(user.login, entry)) });
};

export const createGist: ApiHandler = async (context) => {
  const login = await writer(context);
  const body = await readObject(context);
  const next = {
    description: parseDescription(body["description"]),
    public: parsePublic(body["public"], false),
    files: parseFiles(body["files"]),
  };
  const id = newGistId();
  const gist = await context.catalog.writeGist(login, id, (current) => {
    if (current !== null) throw new HttpError("conflict", "try again");
    return next;
  });
  return json(gistView(gist!), 201);
};

export const getGist: ApiHandler = async (context) => {
  const gist = await loadGist(context);
  return json(gistView(gist, await atVersion(context, gist)));
};

export const updateGist: ApiHandler = async (context) => {
  const login = await writer(context);
  const gist = await loadGist(context);
  if (gist.owner !== login)
    throw new HttpError("forbidden", "only a gist's owner can change it");
  const body = await readObject(context);
  // A field left out, or null, stays as it is.
  const description =
    body["description"] == null
      ? undefined
      : parseDescription(body["description"]);
  const visible =
    body["public"] == null ? undefined : parsePublic(body["public"], false);
  const files = body["files"] == null ? undefined : parseFiles(body["files"]);
  const from = body["version"];
  if (
    from !== undefined &&
    (typeof from !== "number" || !Number.isInteger(from))
  )
    throw new HttpError("unprocessable", "version must be a whole number");
  const saved = await context.catalog.writeGist(login, gist.id, (current) => {
    if (current === null) throw new HttpError("not_found", GIST_NOT_FOUND);
    if (from !== undefined && from !== current.version)
      throw new HttpError("conflict", GIST_STALE);
    return {
      description: description ?? current.description,
      public: visible ?? current.public,
      files: files ?? current.files,
    };
  });
  return json(gistView(saved!));
};

export const deleteGist: ApiHandler = async (context) => {
  const login = await writer(context);
  const gist = await loadGist(context);
  if (gist.owner !== login)
    throw new HttpError("forbidden", "only a gist's owner can delete it");
  await context.catalog.writeGist(login, gist.id, () => null);
  return noContent();
};

// One file's text, as plain text: a browser shows it and never runs it.
export const rawGistFile: ApiHandler = async (context) => {
  const gist = await loadGist(context);
  const name = param(context, "file");
  const at = await atVersion(context, gist);
  const file = (at?.files ?? gist.files).find((each) => each.name === name);
  if (file === undefined)
    throw new HttpError("not_found", "no file of that name in this gist");
  return new Response(file.content, {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
};
