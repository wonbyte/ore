// A repository's activity: its event feed (src/api/events.ts), newest
// first. The feed numbers events in order; a page shows the PAGE numbers
// before `before` (or the newest), so Older needs no cursor from the API.
// A type narrows the events shown within those numbers, so a narrowed
// page can be short or empty while older ones are not.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetRepo, ListEvents } from "../api";
import type { FeedEvent } from "../domain";
import { AppRoute } from "../routes";
import { failed, loading, repoHeader } from "../views";

const PAGE = 50;

const TYPES = [
  [undefined, "All"],
  ["push", "Pushes"],
  ["pull_request", "Pull requests"],
  ["issue", "Issues"],
  ["check", "Checks"],
] as const;
type EventType = Exclude<(typeof TYPES)[number][0], undefined>;

// The feed numbers a page reads: those after `after`, at most `limit`.
function window(before: number | undefined): {
  after: number | undefined;
  limit: number;
} {
  if (before === undefined) return { after: undefined, limit: PAGE };
  const after = Math.max(0, before - 1 - PAGE);
  // A page before the first event reads one and shows none.
  return { after, limit: Math.max(1, before - 1 - after) };
}

function when(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

const PULL_VERBS: Record<string, string> = {
  opened: "opened",
  edited: "edited",
  closed: "closed",
  reopened: "reopened",
  merged: "merged",
  reviewed: "reviewed",
  review_dismissed: "dismissed a review on",
  ready_for_review: "marked ready for review",
  converted_to_draft: "turned into a draft",
  commented: "commented on",
  comment_edited: "edited a comment on",
  thread_resolved: "resolved a thread on",
  thread_reopened: "reopened a thread on",
  auto_merge_enabled: "turned on auto-merge for",
  auto_merge_disabled: "turned off auto-merge for",
  dequeued: "took out of the merge queue",
  review_requested: "asked for reviews on",
  locked: "locked",
  unlocked: "unlocked",
};

const ISSUE_VERBS: Record<string, string> = {
  opened: "opened",
  edited: "edited",
  closed: "closed",
  reopened: "reopened",
  labeled: "changed the labels of",
  assigned: "changed the assignees of",
  milestoned: "changed the milestone of",
  commented: "commented on",
  locked: "locked",
  unlocked: "unlocked",
  pinned: "pinned",
  unpinned: "unpinned",
  transferred: "transferred",
};

function describe<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  event: FeedEvent,
): View.Content<Msg> {
  const params = { owner, name };
  const by = h.strong(event.by || "ore");
  switch (event.type) {
    case "push": {
      const ref = event.ref ?? "";
      const what = ref.startsWith("refs/heads/")
        ? "branch"
        : ref.startsWith("refs/tags/")
          ? "tag"
          : "ref";
      const short = what === "ref" ? ref : ref.replace(/^refs\/\w+\//, "");
      // Linked to the commit pushed, not the name: a branch and a tag can
      // share one, and the ref may be gone since.
      const named =
        event.kind === "delete" || event.after === undefined
          ? h.code(short)
          : h.a
              .attr(
                "href",
                AppRoute.Commits.href({ params, search: { ref: event.after } }),
              )
              .children(h.code(short));
      if (event.kind === "create")
        return h.p.children(by, ` created ${what} `, named);
      if (event.kind === "delete")
        return h.p.children(by, ` deleted ${what} `, named);
      return h.p.children(
        by,
        " pushed to ",
        named,
        event.before === undefined || event.after === undefined
          ? null
          : [
              " (",
              h.code(event.before.slice(0, 7)),
              " → ",
              h.a
                .attr(
                  "href",
                  AppRoute.Commits.href({
                    params,
                    search: { ref: event.after },
                  }),
                )
                .children(h.code(event.after.slice(0, 7))),
              ")",
            ],
      );
    }
    case "pull_request": {
      const number = event.number ?? 0;
      return h.p.children(
        by,
        ` ${PULL_VERBS[event.action ?? ""] ?? event.action ?? "changed"} pull request `,
        h.a
          .attr("href", AppRoute.Pull.href({ params: { ...params, number } }))
          .children(`#${number}`),
      );
    }
    case "issue": {
      const number = event.number ?? 0;
      return h.p.children(
        by,
        ` ${ISSUE_VERBS[event.action ?? ""] ?? event.action ?? "changed"} issue `,
        h.a
          .attr("href", AppRoute.Issue.href({ params: { ...params, number } }))
          .children(`#${number}`),
        event.pull === undefined
          ? null
          : [
              " with pull request ",
              h.a
                .attr(
                  "href",
                  AppRoute.Pull.href({
                    params: { ...params, number: event.pull },
                  }),
                )
                .children(`#${event.pull}`),
            ],
      );
    }
    case "check":
      return h.p.children(
        "Check ",
        h.strong(event.check ?? ""),
        " on ",
        h.code((event.sha ?? "").slice(0, 7)),
        ` ${event.action === "created" ? "was posted" : "changed"}: ${event.status ?? ""}`,
        event.conclusion === undefined ? "" : ` (${event.conclusion})`,
        " by ",
        by,
      );
    default:
      return h.p.children(by, ` ${event.type}`);
  }
}

export const ActivityPage = Html.component({
  name: "ActivityPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    before: Schema.optional(Schema.Number),
    type: Schema.optional(
      Schema.Literals(["push", "pull_request", "issue", "check"]),
    ),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    feed: {
      query: ListEvents,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        ...window(props.before),
        types: props.type,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Activity · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, before, type } = h.props;
      const href = (search: {
        before?: number | undefined;
        type?: EventType | undefined;
      }) => AppRoute.Activity.href({ params: { owner, name }, search });
      return h.section(
        repoHeader(h, owner, name, "activity", h.queries.repo),
        h.nav
          .class("filters")
          .attr("aria-label", "Event type")
          .children(
            TYPES.map(([value, label]) =>
              h.a
                .key(label)
                .attr("href", href({ type: value }))
                .class("filter", value === type && "active")
                .attr("aria-current", value === type ? "page" : "false")
                .children(label),
            ),
          ),
        AsyncResult.match(h.queries.feed, {
          onInitial: () => loading(h, "activity"),
          onFailure: (result) =>
            failed(h, result, "activity", href({ before, type })),
          onSuccess: ({ value }) => {
            const shown = value.events
              .filter((event) => before === undefined || event.seq < before)
              .reverse();
            // The first number this page covers, less one.
            const start =
              before === undefined
                ? Math.max(0, value.next - PAGE)
                : (window(before).after ?? 0);
            // A page past the newest number: the feed never got there.
            const pastEnd = start > value.next;
            // Older numbers hold this repository's events down to the
            // earliest the feed keeps.
            const older =
              !pastEnd &&
              !value.gap &&
              value.earliest !== null &&
              start >= value.earliest;
            return [
              pastEnd
                ? h.p
                    .class("muted")
                    .children("This page is past the newest activity.")
                : shown.length === 0
                  ? h.p
                      .class("muted")
                      .children(
                        type !== undefined
                          ? `None of ${before === undefined ? "the newest" : "this page's"} activity is of this type.`
                          : before === undefined
                            ? "No activity yet."
                            : "No activity here.",
                      )
                  : h.ol
                      .class("list")
                      .children(
                        shown.map((event) =>
                          h.li
                            .key(String(event.seq))
                            .children(
                              describe(h, owner, name, event),
                              h.p
                                .class("muted")
                                .children(
                                  h.time
                                    .attr("datetime", event.at)
                                    .children(when(event.at)),
                                ),
                            ),
                        ),
                      ),
              value.gap && !pastEnd
                ? h.p
                    .class("muted")
                    .children("Older activity is no longer kept.")
                : null,
              before === undefined && !older
                ? null
                : h.nav
                    .class("pager")
                    .attr("aria-label", "Pages")
                    .children(
                      before === undefined
                        ? null
                        : h.a.attr("href", href({ type })).children("Newest"),
                      older
                        ? h.a
                            .attr("href", href({ before: start + 1, type }))
                            .children("Older")
                        : null,
                    ),
            ];
          },
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, ListEvents.layer]));
