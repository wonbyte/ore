// The event feed: what happened in a repository, in order, for agents and
// integrations that would otherwise poll several routes. Pushes, pull
// request activity (opened, reviewed, commented, merged...), checks and
// issue activity all appear here, each with a sequence number. A reader keeps the
// `next` number and asks for the events after it; with `wait`, the call
// is held until an event arrives (up to 25 seconds), so a loop of reads
// sees changes as they happen.
//
// `earliest` is the first event of this repository the feed still keeps
// (null for none), so a reader paging back knows where to stop.
//
// The feed keeps the newest 10,000 events of a repository. A reader that
// falls further behind is told so with `gap: true` and should re-read the
// state it cares about.
//
// The same events as a live stream, and one feed across repositories,
// are in src/api/eventstream.ts.

import { HttpError } from "../errors";
import {
  MAX_FEED_PAGE,
  MAX_FEED_WAIT_MS,
  type FeedEvent,
} from "../artifacts/repo-object";
import { json } from "../http";
import { loadRepo, type ApiHandler } from "./handlers";

const TYPES: ReadonlySet<FeedEvent["type"]> = new Set([
  "push",
  "pull_request",
  "check",
  "issue",
]);

export function intParam(
  url: URL,
  name: string,
  min: number,
  max: number,
): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return null;
  const value = /^[0-9]{1,16}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new HttpError(
      "unprocessable",
      `${name} must be a whole number from ${min} to ${max}`,
    );
  return value;
}

// The `types` query parameter: null for every type.
export function parseTypes(url: URL): ReadonlySet<string> | null {
  const typesParam = url.searchParams.get("types");
  if (typesParam === null) return null;
  const types = new Set(typesParam.split(",").filter((type) => type !== ""));
  if (types.size === 0)
    throw new HttpError(
      "unprocessable",
      "types lists push, pull_request, check or issue",
    );
  for (const type of types)
    if (!TYPES.has(type as FeedEvent["type"]))
      throw new HttpError(
        "unprocessable",
        "types lists push, pull_request, check or issue",
      );
  return types;
}

export const listEvents: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const url = new URL(context.request.url);
  const after = intParam(url, "after", 0, Number.MAX_SAFE_INTEGER);
  const limit = intParam(url, "limit", 1, MAX_FEED_PAGE) ?? 50;
  const waitSeconds = intParam(url, "wait", 0, MAX_FEED_WAIT_MS / 1000) ?? 0;
  const types = parseTypes(url);
  if (waitSeconds > 0 && after === null)
    throw new HttpError("unprocessable", "wait needs an after cursor");

  const object = context.env.REPO_OBJECT.getByName(repo.artifactsName);
  // The object is named after the repository's name, which a deleted and
  // re-created repository shares: only this incarnation's events are shown.
  const wanted = (event: FeedEvent) =>
    event.generation === repo.generation &&
    (types === null || types.has(event.type));
  // A held read is held until a wanted event arrives: events the filter
  // drops move the cursor on and the wait goes on for the time left.
  const deadline = Date.now() + waitSeconds * 1000;
  let cursor = after;
  for (;;) {
    const page = await object.readFeed(
      cursor,
      limit,
      Math.max(0, deadline - Date.now()),
    );
    const events = page.events.filter(wanted);
    if (
      events.length > 0 ||
      page.gap ||
      page.events.length === 0 ||
      waitSeconds === 0 ||
      Date.now() >= deadline
    )
      return json({
        events,
        next: page.next,
        gap: page.gap,
        earliest: await object.feedEarliest(repo.generation),
      });
    cursor = page.next;
  }
};
