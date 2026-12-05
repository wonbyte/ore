// The signed-in user's saved replies (src/api/replies.ts): text kept to
// put in comment boxes, from the Saved replies menu beside each one.
// Saved, changed and deleted with plain form posts from this page.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, ListSavedReplies } from "../api";
import {
  MAX_SAVED_REPLIES,
  MAX_SAVED_REPLY_BODY,
  MAX_SAVED_REPLY_TITLE,
} from "../../catalog/limits";
import { AppRoute } from "../routes";
import {
  date,
  failed,
  formError,
  loading,
  RestoreText,
  writeForm,
} from "../views";

const DONE: Record<string, string> = {
  saved: "Reply saved.",
  updated: "Reply updated.",
  deleted: "Reply deleted.",
};

export const SavedRepliesPage = Html.component({
  name: "SavedRepliesPage",
  props: Schema.Struct({
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    replies: { query: ListSavedReplies, args: () => ({}) },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Saved replies")],
    view: (h) => {
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      // A read-only session lists them but changes nothing.
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const csrf =
        session !== null && session.scope !== "read" ? session.csrf : null;
      const fields = (prefix: string, title: string, body: string) => [
        h.label.attr("for", `${prefix}-title`).children("Title"),
        h.input.attrs({
          id: `${prefix}-title`,
          name: "title",
          required: "",
          maxlength: String(MAX_SAVED_REPLY_TITLE),
          value: title,
          placeholder: "Thanks, merged",
          autocomplete: "off",
        }),
        h.label.attr("for", `${prefix}-body`).children("Reply"),
        h.textarea
          .attrs({
            id: `${prefix}-body`,
            name: "body",
            required: "",
            rows: "6",
            maxlength: String(MAX_SAVED_REPLY_BODY),
            placeholder: "Thanks for the change! Merged.",
          })
          .value(body)
          .onMount(
            RestoreText({ text: body }).pipe(Mount.map(() => Component.noop)),
          ),
      ];
      return h.section.class("narrow").children(
        h.p
          .class("muted small")
          .children(
            h.a
              .attr("href", AppRoute.Settings.href({ search: {} }))
              .children("Settings"),
            " / Saved replies",
          ),
        h.h1("Saved replies"),
        h.p
          .class("muted")
          .children(
            `Text you use often, for any comment box: pick one from its Saved replies menu to put it where the cursor is. Up to ${MAX_SAVED_REPLIES}, yours alone.`,
          ),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        AsyncResult.match(h.queries.replies, {
          onInitial: () => loading(h, "your saved replies"),
          onFailure: (result) =>
            failed(
              h,
              result,
              "page",
              AppRoute.SavedReplies.href({ search: {} }),
            ),
          onSuccess: ({ value }) => [
            value.replies.length === 0
              ? h.div
                  .class("blankslate")
                  .children(
                    h.p(h.strong("No saved replies yet.")),
                    h.p
                      .class("muted")
                      .children(
                        "Save a reply below, then insert it from any comment box.",
                      ),
                  )
              : h.ul
                  .class("list saved-replies")
                  .children(
                    value.replies.map((reply) =>
                      h.li
                        .key(reply.id)
                        .children(
                          h.div
                            .class("saved-reply-head")
                            .children(
                              h.strong(reply.title),
                              h.span
                                .class("muted small")
                                .children(`updated ${date(reply.updatedAt)}`),
                              csrf === null
                                ? null
                                : writeForm(
                                    h,
                                    `/settings/replies/${reply.id}/delete`,
                                    csrf,
                                    h.button
                                      .attr("type", "submit")
                                      .attr(
                                        "aria-label",
                                        `Delete ${reply.title}`,
                                      )
                                      .children("Delete"),
                                  ),
                            ),
                          h.p
                            .class("saved-reply-body muted")
                            .children(reply.body),
                          csrf === null
                            ? null
                            : h.details
                                .class("edit-reply")
                                .children(
                                  h.summary("Edit"),
                                  writeForm(
                                    h,
                                    `/settings/replies/${reply.id}`,
                                    csrf,
                                    ...fields(
                                      `reply-${reply.id}`,
                                      reply.title,
                                      reply.body,
                                    ),
                                    h.div
                                      .class("form-actions")
                                      .children(
                                        h.button
                                          .class("primary")
                                          .attr("type", "submit")
                                          .children("Save changes"),
                                      ),
                                  ),
                                ),
                        ),
                    ),
                  ),
            csrf === null
              ? h.p
                  .class("muted")
                  .children(
                    "Saving replies needs a session started with a write or admin token.",
                  )
              : value.replies.length >= MAX_SAVED_REPLIES
                ? h.p
                    .class("muted")
                    .children(
                      "You have as many saved replies as you may: delete one to save another.",
                    )
                : h.details
                    .class("new")
                    .attr("open", value.replies.length === 0 ? "" : undefined)
                    .children(
                      h.summary.attr("data-hotkey", "c").children("New reply"),
                      writeForm(
                        h,
                        "/settings/replies",
                        csrf,
                        ...fields("reply-new", "", ""),
                        h.div
                          .class("form-actions")
                          .children(
                            h.button
                              .class("primary")
                              .attr("type", "submit")
                              .children("Save reply"),
                          ),
                      ),
                    ),
          ],
        }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, ListSavedReplies.layer]));
