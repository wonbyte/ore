// Editing text: an issue's or pull request's title and description (its
// author or a writer), or an issue comment (its author). One page for the
// three, each a form post (src/api/forms.ts) through the API's own
// handlers, which decide who may.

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
} from "../api";
import type { ApiError } from "../domain";
import { AppRoute } from "../routes";
import {
  administers,
  failed,
  formError,
  loading,
  repoHeader,
  RestoreText,
  writeForm,
} from "../views";

const EditMessage = UiSchema.TaggedEnum({
  EditedBody: { value: Schema.String },
});

const Kind = Schema.Literals(["issue", "pull", "comment"]);

export const EditPage = Html.component({
  name: "EditPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Number,
    kind: Kind,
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
        `Edit ${props.kind === "pull" ? "pull request" : props.kind} · #${props.number} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h, draft) => {
      const { owner, name, number, kind, comment } = h.props;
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
      const back =
        kind === "pull"
          ? AppRoute.Pull.href({ params, search: {} })
          : AppRoute.Issue.href({ params, search: {} });
      const here =
        kind === "issue"
          ? AppRoute.IssueEdit.href({ params, search: {} })
          : kind === "pull"
            ? AppRoute.PullEdit.href({ params, search: {} })
            : AppRoute.IssueCommentEdit.href({
                params: { ...params, comment: comment ?? "" },
                search: {},
              });
      // The three as one shape: who wrote it, its text, and its title
      // (none for a comment).
      const result: AsyncResult.AsyncResult<
        { author: string; body: string; title: string | null },
        ApiError
      > =
        kind === "issue"
          ? AsyncResult.map(h.queries.issue, (v) => ({ ...v, title: v.title }))
          : kind === "pull"
            ? AsyncResult.map(h.queries.pull, (v) => ({ ...v, title: v.title }))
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
          h.label.attr("for", "edit-body").children("Description"),
          h.textarea
            .attrs({ id: "edit-body", name: "body", rows: "12" })
            .value(text)
            .onMount(
              RestoreText({ text }).pipe(Mount.map(() => Component.noop)),
            )
            .on("input", ({ value }) => EditMessage.EditedBody({ value })),
        ];
      };
      return h.section(
        repoHeader(
          h,
          owner,
          name,
          kind === "pull" ? "pulls" : "issues",
          administers(h.queries.repo),
        ),
        h.h2(`Edit ${what}`),
        formError(h, h.props.error),
        AsyncResult.match(result, {
          onInitial: () => loading(h, what),
          onFailure: (failure) => failed(h, failure, what, here),
          onSuccess: ({ value }) => {
            // As the API decides: comments are their author's alone;
            // issues and pull requests also their writers'.
            const allowed =
              session !== null &&
              (value.author === session.login ||
                (kind !== "comment" && writer));
            if (!allowed || session === null)
              return h.p
                .class("muted")
                .children(
                  kind === "comment"
                    ? "Only its author can edit this comment."
                    : `Only its author or a writer can edit this ${what}.`,
                );
            const action =
              kind === "comment"
                ? `${base}/issues/${number}/comments/${encodeURIComponent(comment ?? "")}/edit`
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
                    }),
                  ]),
              ...editor(value.body),
              h.p(
                h.button.attr("type", "submit").children("Save"),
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
    ]),
  );
