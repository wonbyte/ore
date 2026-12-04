// Editing one text file on a branch, or writing a new one: the save is a
// form post (src/api/forms.ts) through the contents API, which commits it
// to the branch through its rules. An edit says which version of the file
// it changed, so a save never quietly replaces a newer one.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetBlob, GetRepo } from "../api";
import { AppRoute } from "../routes";
import {
  administers,
  failed,
  formError,
  loading,
  repoHeader,
  RestoreText,
  writeForm,
  writes,
} from "../views";

const FileEditMessage = UiSchema.TaggedEnum({
  Edited: { value: Schema.String },
});

export const FileEditPage = Html.component({
  name: "FileEditPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    // A branch; the default branch when absent.
    ref: Schema.optional(Schema.String),
    // The file edited, or the directory a new file goes in.
    path: Schema.String,
    editing: Schema.Boolean,
    error: Schema.optional(Schema.String),
  }),
  // The text being written; null until typed in, when the saved text
  // shows.
  model: Schema.NullOr(Schema.String),
  message: FileEditMessage,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    blob: {
      query: GetBlob,
      args: ({ props }) =>
        props.editing && props.path !== ""
          ? {
              owner: props.owner,
              name: props.name,
              ref: props.ref,
              path: props.path,
            }
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: {
      Edited: (_$, { value }) => value,
    },
    head: ({ props }) => [
      Head.title(
        `${props.editing ? `Edit ${props.path}` : "New file"} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h, draft) => {
      const { owner, name, path, editing } = h.props;
      const repo = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value
        : null;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const branch = h.props.ref ?? repo?.defaultBranch;
      const here = editing
        ? AppRoute.FileEdit.href({
            params: { owner, name },
            search: { ref: h.props.ref, path },
          })
        : AppRoute.FileNew.href({
            params: { owner, name },
            search: { ref: h.props.ref, dir: path || undefined },
          });
      const cancel = editing
        ? AppRoute.Blob.href({
            params: { owner, name },
            search: { ref: h.props.ref, path },
          })
        : AppRoute.Tree.href({
            params: { owner, name },
            search: { ref: h.props.ref, path: path || undefined },
          });
      const form = (saved: string, sha: string | undefined, crlf: boolean) => {
        if (session === null || branch === undefined) return null;
        const text = draft ?? saved;
        return writeForm(
          h,
          `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/files`,
          session.csrf,
          h.input.attrs({ type: "hidden", name: "branch", value: branch }),
          ...(sha === undefined
            ? [
                h.label.attr("for", "file-path").children("Path"),
                h.input.attrs({
                  id: "file-path",
                  name: "path",
                  required: "",
                  value: path === "" ? "" : `${path}/`,
                  placeholder: "docs/notes.md",
                }),
              ]
            : [
                h.input.attrs({ type: "hidden", name: "path", value: path }),
                // The version this edit changes.
                h.input.attrs({ type: "hidden", name: "sha", value: sha }),
              ]),
          // Browsers send line breaks as CRLF, and the form route keeps LF
          // unless the file had CRLF to begin with.
          ...(crlf
            ? [h.input.attrs({ type: "hidden", name: "crlf", value: "1" })]
            : []),
          h.label.attr("for", "file-content").children("Content"),
          h.textarea
            .attrs({
              id: "file-content",
              name: "content",
              rows: "24",
              spellcheck: "false",
            })
            .value(text)
            .onMount(
              RestoreText({ text }).pipe(Mount.map(() => Component.noop)),
            )
            .on("input", ({ value }) => FileEditMessage.Edited({ value })),
          h.label
            .attr("for", "file-message")
            .children("Commit message (optional)"),
          h.input.attrs({
            id: "file-message",
            name: "message",
            placeholder:
              sha === undefined ? "Create the file" : `Update ${path}`,
          }),
          h.p(
            h.button.attr("type", "submit").children(`Commit to ${branch}`),
            " ",
            h.a.attr("href", cancel).children("Cancel"),
          ),
        );
      };
      const gate = (body: () => ReturnType<typeof form>) =>
        AsyncResult.isInitial(h.queries.session) || repo === null
          ? loading(h, "editor")
          : session === null
            ? h.p(
                h.a
                  .attr("href", AppRoute.Login.href({ search: { next: here } }))
                  .children("Sign in"),
                " to write files.",
              )
            : !writes(session, repo.yourRole)
              ? h.p
                  .class("muted")
                  .children(
                    "Only writers, signed in with a token that writes, can change files.",
                  )
              : body();
      return h.section(
        repoHeader(h, owner, name, "code", administers(h.queries.repo)),
        h.h2(editing ? `Edit ${path}` : "New file"),
        branch === undefined
          ? null
          : h.p.class("muted").children("On branch ", h.code(branch)),
        formError(h, h.props.error),
        AsyncResult.isFailure(h.queries.repo)
          ? failed(h, h.queries.repo, "repository", here)
          : !editing
            ? gate(() => form("", undefined, false))
            : AsyncResult.match(h.queries.blob, {
                onInitial: () => loading(h, "file"),
                onFailure: (result) => failed(h, result, "file", here),
                onSuccess: ({ value: blob }) =>
                  blob.type !== "blob" ||
                  blob.binary === true ||
                  blob.text === undefined
                    ? h.p
                        .class("muted")
                        .children(
                          "Only text files that are not too large can be edited here.",
                        )
                    : gate(() =>
                        form(
                          blob.text ?? "",
                          blob.oid,
                          (blob.text ?? "").includes("\r\n"),
                        ),
                      ),
              }),
      );
    },
  })
  .pipe(
    Component.provide([CurrentSession.layer, GetRepo.layer, GetBlob.layer]),
  );
