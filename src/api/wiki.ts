// A repository's wiki: pages of Markdown that its readers read and its
// writers edit, each with its recent history.
//
// A page is named by a slug made from its first title ("Getting started"
// -> getting-started) and keeps it when its title changes later, so links
// to it never break. Every save is a new version; the last WIKI_REVISIONS
// versions' text is kept and can be read back. A save names the version
// it was made from, and a save made from an older one is refused (409), so
// two writers never overwrite each other unawares. Deleting a page leaves
// its history; making a page of the same slug again numbers on from it.
//
// Records: src/catalog/model.ts (WikiEntry, WikiPageRecord, WikiRevision);
// writes: catalog.writeWikiPage, one transaction per change.

import {
  MAX_WIKI_BODY_BYTES,
  MAX_WIKI_BODY_STORED_BYTES,
  MAX_WIKI_MESSAGE,
  MAX_WIKI_TITLE,
} from "../catalog/limits";
import type { WikiPageRecord } from "../catalog/model";
import { byteLength } from "../catalog/stratadb";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";

export const WIKI_PAGE_NOT_FOUND = "wiki page not found";
export const WIKI_PAGE_EXISTS = "a wiki page with that name exists";
export const WIKI_STALE = "the page changed since it was opened";
// A slug: words of lower-case letters (in any script, with their marks)
// and digits, joined by single dashes.
export const WIKI_SLUG = /^[\p{L}\p{M}\p{N}]+(?:-[\p{L}\p{M}\p{N}]+)*$/u;
export const MAX_WIKI_SLUG = 60;

// Whether a page name from a path can be a slug wikiSlug gives.
export function isWikiSlug(slug: string): boolean {
  return (
    slug.length <= MAX_WIKI_SLUG &&
    WIKI_SLUG.test(slug) &&
    slug === slug.toLowerCase() &&
    slug === slug.normalize("NFC")
  );
}
// The largest request body: the text with JSON's escapes.
const MAX_BODY = 6 * MAX_WIKI_BODY_BYTES + 4096;

// The slug a title gives: lower case, accents dropped from Latin letters
// (other scripts keep theirs), "+" and "#" spelled out (so C++ and C#
// differ), every run of other characters a dash, cut at a word break to
// at most MAX_WIKI_SLUG characters. Null when the title has no letter or
// digit it can keep.
export function wikiSlug(title: string): string | null {
  const words = title
    .normalize("NFKD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\+/g, " plus ")
    .replace(/#/g, " sharp ")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((word) => word !== "");
  let slug = "";
  for (const word of words) {
    const longer = slug === "" ? word : `${slug}-${word}`;
    if (longer.length > MAX_WIKI_SLUG) {
      // One word longer than a slug: cut it, never inside a character.
      if (slug === "")
        slug = word.slice(0, MAX_WIKI_SLUG).replace(/[\ud800-\udbff]$/, "");
      break;
    }
    slug = longer;
  }
  if (slug === "") return null;
  // "/wiki/new" is the page that makes a page.
  return slug === "new" ? "new-page" : slug;
}

function slugParam(context: ApiContext): string {
  const slug = param(context, "page");
  if (!isWikiSlug(slug)) throw new HttpError("not_found", WIKI_PAGE_NOT_FOUND);
  return slug;
}

function parseTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new HttpError("unprocessable", "title is required");
  const title = value.trim();
  if (title.length > MAX_WIKI_TITLE || /[\u0000-\u001f\u007f]/.test(title))
    throw new HttpError(
      "unprocessable",
      `title must be at most ${MAX_WIKI_TITLE} characters, on one line`,
    );
  return title;
}

function parseBody(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string")
    throw new HttpError("unprocessable", "body must be a string");
  const body = value.replace(/\r\n?/g, "\n");
  if (
    byteLength(body) > MAX_WIKI_BODY_BYTES ||
    byteLength(JSON.stringify(body)) > MAX_WIKI_BODY_STORED_BYTES
  )
    throw new HttpError(
      "unprocessable",
      `a page's text must be at most ${MAX_WIKI_BODY_BYTES / 1024} KiB (less with many quotes, backslashes or control characters)`,
    );
  return body;
}

function parseMessage(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string")
    throw new HttpError("unprocessable", "message must be a string");
  const message = value.trim();
  if (
    message.length > MAX_WIKI_MESSAGE ||
    /[\u0000-\u001f\u007f]/.test(message)
  )
    throw new HttpError(
      "unprocessable",
      `message must be at most ${MAX_WIKI_MESSAGE} characters, on one line`,
    );
  return message;
}

function parseVersion(value: unknown, required: boolean): number | undefined {
  if (value === undefined || value === null) {
    if (required)
      throw new HttpError(
        "unprocessable",
        "version is required: the version the change was made from",
      );
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
    throw new HttpError("unprocessable", "version must be a positive integer");
  return value;
}

async function readObject(request: Request): Promise<Record<string, unknown>> {
  const body = await readJson<unknown>(request, MAX_BODY);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  return body as Record<string, unknown>;
}

async function writer(context: ApiContext) {
  const access = await loadRepo(context, "write");
  if (access.principal === null || access.principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token cannot edit the wiki");
  return { repo: access.repo, login: access.principal.user.login };
}

// A live page (never a tombstone) or 404.
function live(page: WikiPageRecord | null): WikiPageRecord {
  if (page === null || page.deleted === true)
    throw new HttpError("not_found", WIKI_PAGE_NOT_FOUND);
  return page;
}

function view(page: WikiPageRecord) {
  return {
    slug: page.slug,
    title: page.title,
    body: page.body,
    version: page.version,
    updatedAt: page.updatedAt,
    updatedBy: page.updatedBy,
  };
}

// GET /api/repos/:owner/:name/wiki: its pages by title.
export const listWikiPages: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  return json({ pages: await context.catalog.getWikiIndex(repo) });
};

// GET /api/repos/:owner/:name/wiki/:page?version=: a page now, or as it
// was at a kept version (its text and title only).
export const getWikiPage: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const slug = slugParam(context);
  const raw = context.url.searchParams.get("version");
  const page = await context.catalog.getWikiPage(repo, slug);
  if (raw === null) return json(view(live(page)));
  if (!/^[1-9][0-9]{0,8}$/.test(raw))
    throw new HttpError("unprocessable", "version must be a positive integer");
  const version = Number(raw);
  const change = page?.history.find((each) => each.version === version);
  const revision =
    page === null || version > page.version
      ? null
      : await context.catalog.getWikiRevision(repo, slug, version);
  if (revision === null)
    throw new HttpError("not_found", "that version of the page is not kept");
  return json({
    slug,
    title: revision.title,
    body: revision.body,
    version,
    current: page !== null && page.deleted !== true && page.version === version,
    ...(change === undefined
      ? {}
      : { updatedAt: change.at, updatedBy: change.by }),
  });
};

// GET /api/repos/:owner/:name/wiki/:page/history: its changes, newest
// first, also for a deleted page.
export const getWikiHistory: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const slug = slugParam(context);
  const page = await context.catalog.getWikiPage(repo, slug);
  if (page === null) throw new HttpError("not_found", WIKI_PAGE_NOT_FOUND);
  return json({
    slug,
    title: page.title,
    version: page.version,
    deleted: page.deleted === true,
    history: [...page.history].reverse(),
  });
};

// POST /api/repos/:owner/:name/wiki {title, body?, message?}: a new page
// (writers). Its slug comes from the title; one in use is a 409.
export const createWikiPage: ApiHandler = async (context) => {
  const { repo, login } = await writer(context);
  const body = await readObject(context.request);
  const title = parseTitle(body["title"]);
  const text = parseBody(body["body"]);
  const message = parseMessage(body["message"]);
  const slug = wikiSlug(title);
  if (slug === null)
    throw new HttpError(
      "unprocessable",
      "the title needs a letter or digit to name the page by",
    );
  const page = await context.catalog.writeWikiPage(
    repo,
    slug,
    login,
    message,
    (current) => {
      if (current !== null && current.deleted !== true)
        throw new HttpError("conflict", WIKI_PAGE_EXISTS);
      return { title, body: text };
    },
  );
  return json(view(page), 201);
};

// PUT /api/repos/:owner/:name/wiki/:page {title, body, message?,
// version}: saves a change made from `version` (writers); 409 when the
// page has changed since.
export const updateWikiPage: ApiHandler = async (context) => {
  const { repo, login } = await writer(context);
  const slug = slugParam(context);
  const body = await readObject(context.request);
  const title = parseTitle(body["title"]);
  const text = parseBody(body["body"]);
  const message = parseMessage(body["message"]);
  const version = parseVersion(body["version"], true);
  const page = await context.catalog.writeWikiPage(
    repo,
    slug,
    login,
    message,
    (current) => {
      const now = live(current);
      if (now.version !== version) throw new HttpError("conflict", WIKI_STALE);
      return { title, body: text };
    },
  );
  return json(view(page));
};

// DELETE /api/repos/:owner/:name/wiki/:page?version=: deletes it
// (writers), from `version` when given; its history stays.
export const deleteWikiPage: ApiHandler = async (context) => {
  const { repo, login } = await writer(context);
  const slug = slugParam(context);
  const raw = context.url.searchParams.get("version");
  let version: number | undefined;
  if (raw !== null) {
    if (!/^[1-9][0-9]{0,8}$/.test(raw))
      throw new HttpError(
        "unprocessable",
        "version must be a positive integer",
      );
    version = Number(raw);
  } else if (context.request.headers.get("content-type")?.includes("json")) {
    version = parseVersion(
      (await readObject(context.request))["version"],
      false,
    );
  }
  await context.catalog.writeWikiPage(repo, slug, login, "", (current) => {
    const now = live(current);
    if (version !== undefined && now.version !== version)
      throw new HttpError("conflict", WIKI_STALE);
    return null;
  });
  return noContent();
};
