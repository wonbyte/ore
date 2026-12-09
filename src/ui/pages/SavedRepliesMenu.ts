// The Saved replies menu beside a comment box: each of the viewer's saved
// replies (src/api/replies.ts), put into the box where the cursor is by
// ui/replies.ts. Shown only to a signed-in viewer, and only once the page's
// script runs (it is what inserts them).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { ListSavedReplies } from "../api";
import { AppRoute } from "../routes";

export const SavedRepliesMenu = Html.component({
  name: "SavedRepliesMenu",
  // The id of the textarea the replies go into.
  props: Schema.Struct({ target: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { replies: { query: ListSavedReplies, args: () => ({}) } },
})
  .make({
    init: () => null,
    update: () => null,
    view: (h) => {
      const replies = AsyncResult.isSuccess(h.queries.replies)
        ? h.queries.replies.value.replies
        : null;
      const failedToLoad = AsyncResult.isFailure(h.queries.replies);
      const manage = h.a
        .class("saved-replies-manage")
        .attr("href", AppRoute.SavedReplies.href({ search: {} }))
        .children(
          replies === null || replies.length === 0
            ? "Create a saved reply"
            : "Manage saved replies",
        );
      return h.details.class("saved-replies-menu").children(
        // Named by what it shows (WCAG 2.5.3); the title says what it does.
        h.summary
          .attr("title", "Insert a saved reply")
          .children("Saved replies"),
        h.div
          .class("menu")
          .attr("role", "menu")
          .children(
            replies === null || replies.length === 0
              ? h.p
                  .class("muted small")
                  .children(
                    failedToLoad
                      ? "Your saved replies could not be loaded. Reload the page to try again."
                      : replies === null
                        ? "Loading…"
                        : "No saved replies yet.",
                  )
              : h.ul.children(
                  replies.map((reply) =>
                    h.li.key(reply.id).children(
                      h.button
                        .class("quiet")
                        .attrs({
                          type: "button",
                          role: "menuitem",
                          "data-insert-reply": h.props.target,
                          "data-reply": reply.body,
                        })
                        .children(
                          h.strong(reply.title),
                          h.span
                            .class("muted small")
                            .children(reply.body.slice(0, 80)),
                        ),
                    ),
                  ),
                ),
            manage,
          ),
      );
    },
  })
  .pipe(Component.provide([ListSavedReplies.layer]));
