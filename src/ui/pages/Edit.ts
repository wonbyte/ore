// Editing text: an issue's or pull request's title and description (its
// author or a writer), or a comment (its author): on an issue, or a
// review thread's opening comment or reply. One page for them all, each a
// form post (src/api/forms.ts) through the API's own handlers, which
// decide who may.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetIssue,
  GetIssueComment,
  GetPull,
  GetRepo,
  GetThread,
  GetThreadReply,
} from "../api";
import { editedDigest } from "../digest";
import type { ApiError } from "../domain";
import { AppRoute } from "../routes";
import {
  failed,
  formError,
  loading,
  writesLocked,
  repoHeader,
  RestoreText,
  writeForm,
} from "../views";

const EditMessage = UiSchema.TaggedEnum({
  EditedBody: { value: Schema.String },
});

const Kind = Schema.Literals(["issue", "pull", "comment", "thread", "reply"]);

// The longest title the API takes (MAX_ISSUE_TITLE and MAX_PULL_TITLE in
// src/catalog/model.ts).
const MAX_TITLE = 256;

export const EditPage = Html.component({
  name: "EditPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Number,
    kind: Kind,
    // The review thread, for a thread's comment or reply.
    thread: Schema.optional(Schema.String),
    comment: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
  }),
  // The text being edited; null until typed in, when the saved text shows.
  model: Schema.NullOr(Schema.String),
  message: EditMessage,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    issue: {
      query: GetIssue,
      args: ({ props }) =>
        props.kind === "issue"
          ? { owner: props.owner, name: props.name, number: props.number }
          : undefined,
    },
    pull: {
      query: GetPull,
      args: ({ props }) =>
        props.kind === "pull"
          ? { owner: props.owner, name: props.name, number: props.number }
          : undefined,
    },
    thread: {
      query: GetThread,
      args: ({ props }) =>
        props.kind === "thread" && props.thread !== undefined
          ? {
              owner: props.owner,
              name: props.name,
              number: props.number,
              thread: props.thread,
            }
          : undefined,
    },
    reply: {
      query: GetThreadReply,
      args: ({ props }) =>
        props.kind === "reply" &&
        props.thread !== undefined &&
        props.comment !== undefined
          ? {
              owner: props.owner,
              name: props.name,
              number: props.number,
              thread: props.thread,
              comment: props.comment,
            }
          : undefined,
    },
    comment: {
      query: GetIssueComment,
      args: ({ props }) =>
        props.kind === "comment" && props.comment !== undefined
          ? {
              owner: props.owner,
              name: props.name,
              number: props.number,
              comment: props.comment,
            }
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: {
      EditedBody: (_$, { value }) => value,
    },
    head: ({ props }) => [
      Head.title(
        `Edit ${props.kind === "pull" ? "pull request" : props.kind === "issue" ? "issue" : "comment"} · #${props.number} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h, draft) => {
      const { owner, name, number, kind, thread, comment } = h.props;
      // A comment of the pull request's review threads, or of an issue.
      const onPull = kind === "pull" || kind === "thread" || kind === "reply";
      const isComment = kind !== "issue" && kind !== "pull";
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const writer =
        session !== null &&
        session.scope !== "read" &&
        (role === "write" || role === "admin");
      const params = { owner, name, number };
      // Back to the thread for its comments.
      const back = onPull
        ? `${AppRoute.Pull.href({ params, search: {} })}${isComment ? `#thread-${thread ?? ""}` : ""}`
        : AppRoute.Issue.href({ params, search: {} });
      const here =
        kind === "issue"
          ? AppRoute.IssueEdit.href({ params, search: {} })
          : kind === "pull"
            ? AppRoute.PullEdit.href({ params, search: {} })
            : kind === "thread"
              ? AppRoute.ThreadEdit.href({
                  params: { ...params, thread: thread ?? "" },
                  search: {},
                })
              : kind === "reply"
                ? AppRoute.ThreadReplyEdit.href({
                    params: {
                      ...params,
                      thread: thread ?? "",
                      comment: comment ?? "",
                    },
                    search: {},
                  })
                : AppRoute.IssueCommentEdit.href({
                    params: { ...params, comment: comment ?? "" },
                    search: {},
                  });
      // Each kind as one shape: who wrote it, its text, and its title
      // (none for a comment).
      const result: AsyncResult.AsyncResult<
        { author: string; body: string; title: string | null },
        ApiError
      > =
        kind === "issue"
          ? AsyncResult.map(h.queries.issue, (v) => ({ ...v, title: v.title }))
          : kind === "pull"
            ? AsyncResult.map(h.queries.pull, (v) => ({ ...v, title: v.title }))
            : kind === "thread"
              ? AsyncResult.map(h.queries.thread, (v) => ({
                  author: v.author,
                  body: v.body,
                  title: null,
                }))
              : kind === "reply"
                ? AsyncResult.map(h.queries.reply, (v) => ({
                    author: v.author,
                    body: v.body,
                    title: null,
                  }))
                : AsyncResult.map(h.queries.comment, (v) => ({
                    ...v,
                    title: null,
                  }));
      const what =
        kind === "issue"
          ? "issue"
          : kind === "pull"
            ? "pull request"
            : "comment";

      const editor = (saved: string) => {
        const text = draft ?? saved;
        return [
          h.label
            .attr("for", "edit-body")
            .children(isComment ? "Comment" : "Description"),
          h.textarea
            .attrs({
              id: "edit-body",
              name: "body",
              rows: "12",
              // The API takes no empty comment.
              ...(isComment ? { required: "" } : {}),
            })
            .value(text)
            .onMount(
              RestoreText({ text }).pipe(Mount.map(() => Component.noop)),
            )
            .on("input", ({ value }) => EditMessage.EditedBody({ value })),
        ];
      };
      return h.section(
        repoHeader(h, owner, name, onPull ? "pulls" : "issues", h.queries.repo),
        h.h2(`Edit ${what}`),
        formError(h, h.props.error),
        AsyncResult.match(result, {
          onInitial: () => loading(h, what),
          onFailure: (failure) => failed(h, failure, what, here),
          onSuccess: ({ value }) => {
            // Wait for who is asking before saying who may.
            if (
              AsyncResult.isInitial(h.queries.session) ||
              AsyncResult.isInitial(h.queries.repo)
            )
              return loading(h, what);
            if (session === null)
              return h.p(
                h.a
                  .attr("href", AppRoute.Login.href({ search: { next: here } }))
                  .children("Sign in"),
                ` to edit this ${what}.`,
              );
            // As the API decides: a read-only session writes nothing;
            // comments are their author's alone; issues and pull requests
            // also their writers'.
            const archived = writesLocked(h.queries.repo);
            const allowed =
              session.scope !== "read" &&
              !archived &&
              (value.author === session.login || (!isComment && writer));
            if (!allowed)
              return h.p
                .class("muted")
                .children(
                  archived && !AsyncResult.isSuccess(h.queries.repo)
                    ? "Loading the repository…"
                    : archived
                      ? "This repository is archived, so it is read-only."
                      : session.scope === "read"
                        ? "This session is read-only: sign in with a token that writes to edit."
                        : isComment
                          ? "Only its author can edit this comment."
                          : `Only its author or a writer can edit this ${what}.`,
                );
            const action =
              kind === "comment"
                ? `${base}/issues/${number}/comments/${encodeURIComponent(comment ?? "")}/edit`
                : kind === "thread"
                  ? `${base}/pulls/${number}/threads/${encodeURIComponent(thread ?? "")}/edit`
                  : kind === "reply"
                    ? `${base}/pulls/${number}/threads/${encodeURIComponent(thread ?? "")}/comments/${encodeURIComponent(comment ?? "")}/edit`
                    : `${base}/${kind === "pull" ? "pulls" : "issues"}/${number}/edit`;
            const title = value.title;
            return writeForm(
              h,
              action,
              session.csrf,
              ...(title === null
                ? []
                : [
                    h.label.attr("for", "edit-title").children("Title"),
                    h.input.attrs({
                      id: "edit-title",
                      name: "title",
                      value: title,
                      required: "",
                      maxlength: String(MAX_TITLE),
                    }),
                  ]),
              // What the form was filled with, so a save cannot quietly
              // overwrite a newer edit.
              h.input.attrs({
                type: "hidden",
                name: "shown",
                value: editedDigest(title, value.body),
              }),
              ...editor(value.body),
              h.p(
                h.button
                  .class("primary")
                  .attr("type", "submit")
                  .children("Save"),
                " ",
                h.a.attr("href", back).children("Cancel"),
              ),
            );
          },
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      GetIssue.layer,
      GetPull.layer,
      GetIssueComment.layer,
      GetThread.layer,
      GetThreadReply.layer,
    ]),
  );
