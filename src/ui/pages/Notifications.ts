// The signed-in viewer's notifications (/settings/notifications): the
// latest activity on each issue and pull request they watch or take part
// in, newest first, with forms to mark one or all read.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, ListNotifications } from "../api";
import { AppRoute } from "../routes";
import { date, failed, loading, writeForm } from "../views";

const READ = "/settings/notifications/read";

// What happened, in words.
const ACTIONS: Record<string, string> = {
  opened: "opened",
  closed: "closed",
  reopened: "reopened",
  merged: "merged",
  assigned: "changed the assignees of",
  commented: "commented on",
  reviewed: "reviewed",
  review_dismissed: "dismissed a review on",
  ready_for_review: "marked ready for review",
  edited: "edited",
  comment_edited: "edited a comment on",
  review_requested: "asked for your review on",
  dequeued: "took out of the merge queue",
};

const REASONS: Record<string, string> = {
  mention: "mentioned you",
  review_requested: "review requested",
  participating: "participating",
  watching: "watching",
};

export const NotificationsPage = Html.component({
  name: "NotificationsPage",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    inbox: { query: ListNotifications, args: () => ({}) },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Notifications")],
    view: (h) => {
      const here = AppRoute.Notifications.href({});
      const csrf =
        AsyncResult.isSuccess(h.queries.session) &&
        h.queries.session.value !== null &&
        h.queries.session.value.scope !== "read"
          ? h.queries.session.value.csrf
          : null;
      return h.section(
        h.h1("Notifications"),
        AsyncResult.match(h.queries.inbox, {
          onInitial: () => loading(h, "notifications"),
          onFailure: (result) => failed(h, result, "notifications", here),
          onSuccess: ({ value }) => [
            h.p
              .class("muted")
              .children(
                value.unread === 1 ? "1 unread" : `${value.unread} unread`,
                " · Watch a repository from its page to hear of all its issues and pull requests.",
              ),
            ...(csrf !== null && value.unread > 0
              ? [
                  writeForm(
                    h,
                    READ,
                    csrf,
                    h.button
                      .attr("type", "submit")
                      .children("Mark all as read"),
                  ),
                ]
              : []),
            value.notifications.length === 0
              ? h.p.class("muted").children("Nothing yet.")
              : h.ul.class("list notifications").children(
                  value.notifications.map((entry) => {
                    const params = { owner: entry.owner, name: entry.name };
                    const number = entry.number;
                    const href =
                      entry.kind === "pull"
                        ? AppRoute.Pull.href({ params: { ...params, number } })
                        : AppRoute.Issue.href({
                            params: { ...params, number },
                          });
                    return h.li
                      .key(entry.id)
                      .class(entry.unread ? "unread" : "read")
                      .children(
                        h.p
                          .class("muted")
                          .children(
                            entry.repo,
                            ` · ${entry.kind === "pull" ? "pull request" : "issue"} #${number}`,
                            ...(entry.unread
                              ? [" ", h.span.class("badge").children("unread")]
                              : []),
                          ),
                        h.a.attr("href", href).children(h.strong(entry.title)),
                        h.p.class("muted").children(
                          // No actor: a push merged it (or closed it, by merging a
                          // pull request that fixes it).
                          // ore itself took it out of a merge queue.
                          `${entry.by === "" ? (entry.action === "dequeued" ? "ore" : "A push") : entry.by} ${ACTIONS[entry.action] ?? entry.action} it · `,
                          h.time
                            .attr("datetime", entry.at)
                            .children(date(entry.at)),
                          ` · ${REASONS[entry.reason] ?? "watching"}`,
                        ),
                        ...(csrf !== null && entry.unread
                          ? [
                              writeForm(
                                h,
                                READ,
                                csrf,
                                h.input.attrs({
                                  type: "hidden",
                                  name: "id",
                                  value: entry.id,
                                }),
                                h.button
                                  .attr("type", "submit")
                                  .children("Mark read"),
                              ),
                            ]
                          : []),
                      );
                  }),
                ),
          ],
        }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, ListNotifications.layer]));
