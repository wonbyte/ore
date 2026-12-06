// Editing one text file on a branch, or writing a new one: the save is a
// form post (src/api/forms.ts) through the contents API, which commits it
// to the branch through its rules. An edit says which version of the file
// it changed, so a save never quietly replaces a newer one.

import { Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetBlob, GetRepo, GetTree } from "../api";
import type { Blob } from "../domain";
import { AppRoute } from "../routes";
import {
  failed,
  formError,
  loading,
  repoHeader,
  writeForm,
  writes,
} from "../views";

// The modes the contents API writes (FILE_MODES in src/git/edit.ts).
export const REGULAR_FILE = /^100(644|755)$/;

// Why a file cannot be edited here, or null when it can: it must be text
// on a branch, which the API takes back whole (no NUL anywhere), with one
// kind of line ending the form can restore (browsers send CRLF).
export function uneditable(blob: Blob): string | null {
  if (!blob.branch) return "Files can be edited only on a branch.";
  if (
    !REGULAR_FILE.test(blob.mode) ||
    blob.binary === true ||
    blob.text === undefined
  )
    return "Only text files that are not too large can be edited here.";
  const text = blob.text;
  if (text.includes("\u0000")) return "This file holds NUL bytes.";
  const crlf = text.includes("\r\n");
  if (/\r(?!\n)/.test(text) || (crlf && /(^|[^\r])\n/.test(text)))
    return "This file mixes line endings, which this editor would not keep.";
  return null;
}

// The editor's text: put back after hydration (as RestoreText), kept in
// the tab's session storage as it is typed, and, when a save came back
// refused, restored from there so the edit is not lost.
// The browser's session storage; typed here since the Worker's types know
// no DOM (mounts run only in the browser).
interface DraftStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export function draftStore(): DraftStore | undefined {
  return (globalThis as { sessionStorage?: DraftStore }).sessionStorage;
}

export const EditorText = Mount.make(
  "EditorText",
  {
    args: { text: Schema.String, key: Schema.String, restore: Schema.Boolean },
  },
  (
    node: {
      value: string;
      dispatchEvent(event: Event): boolean;
      addEventListener(type: "input", listener: () => void): void;
    },
    { text, key, restore },
  ) =>
    Effect.sync(() => {
      let saved: string | null = null;
      try {
        saved = restore ? (draftStore()?.getItem(key) ?? null) : null;
      } catch {
        // Storage may be unavailable: the saved text shows.
      }
      if (saved !== null && saved !== text) {
        node.value = saved;
        node.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (node.value !== text) node.value = text;
      node.addEventListener("input", () => {
        try {
          draftStore()?.setItem(key, node.value);
        } catch {
          // Nothing kept: a refused save then shows the saved text.
        }
      });
    }),
);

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
    // For a new file: whether the ref is a branch with commits.
    root: {
      query: GetTree,
      args: ({ props }) =>
        props.editing
          ? undefined
          : { owner: props.owner, name: props.name, ref: props.ref, path: "" },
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
              EditorText({
                text,
                key: `ore-draft:${owner}/${name}:${branch}:${sha === undefined ? "new" : path}`,
                restore: h.props.error !== undefined,
              }).pipe(Mount.map(() => Component.noop)),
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
            h.button
              .class("primary")
              .attr("type", "submit")
              .children(`Commit to ${branch}`),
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
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.h2(editing ? `Edit ${path}` : "New file"),
        branch === undefined
          ? null
          : h.p.class("muted").children("On branch ", h.code(branch)),
        formError(h, h.props.error),
        AsyncResult.isFailure(h.queries.repo)
          ? failed(h, h.queries.repo, "repository", here)
          : !editing
            ? AsyncResult.match(h.queries.root, {
                onInitial: () => loading(h, "branch"),
                onFailure: (result) => failed(h, result, "branch", here),
                onSuccess: ({ value: root }) =>
                  !root.branch
                    ? h.p
                        .class("muted")
                        .children("Files can be written only to a branch.")
                    : root.commit === null
                      ? h.p
                          .class("muted")
                          .children(
                            "This repository is empty: push a branch first.",
                          )
                      : gate(() => form("", undefined, false)),
              })
            : path === ""
              ? h.p(
                  "No file named. ",
                  h.a
                    .attr(
                      "href",
                      AppRoute.FileNew.href({
                        params: { owner, name },
                        search: { ref: h.props.ref },
                      }),
                    )
                    .children("Write a new file"),
                  " instead.",
                )
              : AsyncResult.match(h.queries.blob, {
                  onInitial: () => loading(h, "file"),
                  onFailure: (result) => failed(h, result, "file", here),
                  onSuccess: ({ value: blob }) => {
                    const reason = uneditable(blob);
                    return reason !== null
                      ? h.p.class("muted").children(reason)
                      : gate(() =>
                          form(
                            blob.text ?? "",
                            blob.oid,
                            (blob.text ?? "").includes("\r\n"),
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
      GetTree.layer,
      GetBlob.layer,
    ]),
  );
