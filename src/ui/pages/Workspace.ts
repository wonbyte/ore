// The browser workspace: browse a branch's files, edit several, write new
// ones, rename and delete, and commit them all together as one commit
// (src/api/forms.ts, through the contents API's POST .../commits). What
// is open (`dir`, `path`) is in the address; the changes are the page's
// model, kept in the tab's session storage, so they survive moving around
// the files, a reload and a refused commit.

import { Effect, Option, Schema } from "effect";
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
  RestoreText,
  writeForm,
  writes,
} from "../views";
import { draftStore, REGULAR_FILE, uneditable } from "./FileEdit";

// The most files one commit from here changes (MAX_COMMIT_CHANGES in
// src/api/contents.ts).
export const MAX_WORKSPACE_CHANGES = 100;

// One file's change: `text` is its new text (absent to delete it); `sha`
// the version it was made to (absent for a new file); `crlf` whether the
// file's lines end in CRLF, which the editor shows as LF.
const Change = Schema.Struct({
  sha: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  crlf: Schema.Boolean,
});
type Change = typeof Change.Type;
const Changes = Schema.Record(Schema.String, Change);
type Changes = typeof Changes.Type;

const WorkspaceMessage = UiSchema.TaggedEnum({
  // The changes kept in the tab, put back.
  Restored: { value: Schema.String },
  Edited: {
    path: Schema.String,
    sha: Schema.optional(Schema.String),
    crlf: Schema.Boolean,
    // The text as saved, LF: typing back to it is no change.
    saved: Schema.optional(Schema.String),
    value: Schema.String,
  },
  Deleted: { path: Schema.String, sha: Schema.String, crlf: Schema.Boolean },
  Reverted: { path: Schema.String },
  RenameTyped: { path: Schema.String, value: Schema.String },
  Renamed: {
    from: Schema.String,
    sha: Schema.optional(Schema.String),
    to: Schema.String,
    text: Schema.String,
    crlf: Schema.Boolean,
  },
});

const Model = Schema.Struct({
  changes: Changes,
  renameTo: Schema.String,
  // The file the rename field was typed for.
  renameFor: Schema.String,
  // The rename just made, so the old path says where the file went.
  moved: Schema.NullOr(
    Schema.Struct({ from: Schema.String, to: Schema.String }),
  ),
});
type Model = typeof Model.Type;

function draftKey(owner: string, name: string, branch: string): string {
  return `ore-workspace:${owner}/${name}:${branch}`;
}

// What the tab kept, if it is the shape this page writes.
export function changesFrom(text: string): Changes | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const entries = Object.entries(value as Record<string, unknown>);
  // Never more than the page itself lets pile up, which may pass the
  // commit's limit: those are kept, so some can be reverted.
  if (entries.length > 10 * MAX_WORKSPACE_CHANGES) return null;
  const out: Record<string, Change> = {};
  for (const [path, change] of entries) {
    if (typeof change !== "object" || change === null) return null;
    const { sha, text: body, crlf } = change as Record<string, unknown>;
    if (
      (sha !== undefined && typeof sha !== "string") ||
      (body !== undefined && typeof body !== "string") ||
      typeof crlf !== "boolean" ||
      (sha === undefined && body === undefined)
    )
      return null;
    out[path] = {
      crlf,
      ...(sha !== undefined ? { sha } : {}),
      ...(body !== undefined ? { text: body } : {}),
    };
  }
  return out;
}

// The list the contents API commits.
export function commitList(
  changes: Changes,
): { path: string; content?: string; sha?: string }[] {
  return Object.entries(changes)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, change]) => ({
      path,
      ...(change.text !== undefined
        ? {
            content: change.crlf
              ? change.text.replace(/\n/g, "\r\n")
              : change.text,
          }
        : {}),
      ...(change.sha !== undefined ? { sha: change.sha } : {}),
    }));
}

function without(changes: Changes, path: string): Changes {
  const { [path]: _, ...rest } = changes;
  return rest;
}

// Keeps the model's changes (this hidden field's value) in the tab's
// session storage as they change, and puts them back when the page opens;
// after a commit landed (`done`, its id), forgets them, once: edits made
// after it are kept like any others, even if the address still names it.
type DraftNode = {
  value: string;
  dispatchEvent(event: Event): boolean;
  form: { addEventListener(type: "submit", listener: () => void): void } | null;
};
const WorkspaceDraft = Mount.make(
  "WorkspaceDraft",
  { args: { key: Schema.String, done: Schema.String } },
  (node: DraftNode, { key, done }) =>
    Effect.sync(() => {
      const store = (() => {
        try {
          return draftStore();
        } catch {
          return undefined;
        }
      })();
      if (store === undefined) return;
      let cleared = true;
      if (done !== "") {
        try {
          cleared = store.getItem(`${key}:done`) === done;
          if (!cleared) {
            store.removeItem(key);
            store.setItem(`${key}:done`, done);
          }
        } catch {
          // Nothing was kept.
        }
      }
      if (cleared) {
        let saved: string | null = null;
        try {
          saved = store.getItem(key);
        } catch {
          // Storage may be unavailable: the branch as it is shows.
        }
        if (saved !== null && saved !== node.value && changesFrom(saved)) {
          node.value = saved;
          node.dispatchEvent(new Event("input"));
        }
      }
      let last = node.value;
      const save = () => {
        if (node.value === last) return;
        last = node.value;
        try {
          if (node.value === "{}") store.removeItem(key);
          else store.setItem(key, node.value);
        } catch {
          // Nothing kept: a reload shows the branch as it is.
        }
      };
      const Observer = (
        globalThis as {
          MutationObserver?: new (callback: () => void) => {
            observe(target: unknown, options: object): void;
          };
        }
      ).MutationObserver;
      if (Observer !== undefined)
        new Observer(save).observe(node, {
          attributes: true,
          attributeFilter: ["value"],
        });
      node.form?.addEventListener("submit", save);
    }),
);

// A typed path as a tree names it: no spaces around it, no empty parts.
export function normalPath(typed: string): string {
  return typed
    .trim()
    .split("/")
    .filter((part) => part !== "")
    .join("/");
}

// The file open: a typed new one (`new`), normalized, or `path` exactly.
function openPath(props: {
  path?: string | undefined;
  new?: string | undefined;
}) {
  return props.new !== undefined ? normalPath(props.new) : (props.path ?? "");
}

function parentOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

function kindOf(change: Change): "deleted" | "new" | "edited" {
  return change.text === undefined
    ? "deleted"
    : change.sha === undefined
      ? "new"
      : "edited";
}

export const WorkspacePage = Html.component({
  name: "WorkspacePage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    // A branch; the default branch when absent.
    ref: Schema.optional(Schema.String),
    // The directory listed, and the file open.
    dir: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
    // A new file's path, as typed.
    new: Schema.optional(Schema.String),
    // The commit just made, after which the changes are forgotten.
    done: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
  }),
  model: Model,
  message: WorkspaceMessage,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    tree: {
      query: GetTree,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        ref: props.ref,
        path: props.dir ?? "",
      }),
    },
    blob: {
      query: GetBlob,
      args: ({ props }) =>
        openPath(props) === ""
          ? undefined
          : {
              owner: props.owner,
              name: props.name,
              ref: props.ref,
              path: openPath(props),
            },
    },
  },
})
  .make({
    init: () => ({ changes: {}, renameTo: "", renameFor: "", moved: null }),
    update: {
      Restored: ({ model }, { value }) => {
        const changes = changesFrom(value);
        return changes === null ? model : { ...model, changes };
      },
      Edited: (
        { model },
        { path, sha: loaded, crlf: ending, saved, value },
      ) => {
        // A change keeps the version it was first made to, whatever the
        // branch holds now: the commit is checked against that one.
        const before = model.changes[path];
        const sha = before === undefined ? loaded : before.sha;
        const crlf = before === undefined ? ending : before.crlf;
        // Back to the text as saved: no change at all.
        if (sha !== undefined && saved === value)
          return { ...model, changes: without(model.changes, path) };
        return {
          ...model,
          changes: {
            ...model.changes,
            [path]: {
              crlf,
              text: value,
              ...(sha !== undefined ? { sha } : {}),
            },
          },
        };
      },
      Deleted: ({ model }, { path, sha, crlf }) => ({
        ...model,
        changes: { ...model.changes, [path]: { sha, crlf } },
      }),
      Reverted: ({ model }, { path }) => ({
        ...model,
        changes: without(model.changes, path),
        moved:
          model.moved !== null &&
          (model.moved.from === path || model.moved.to === path)
            ? null
            : model.moved,
      }),
      RenameTyped: ({ model }, { path, value }) => ({
        ...model,
        renameTo: value,
        renameFor: path,
      }),
      Renamed: ({ model }, { from, sha, to, text, crlf }) => {
        const target = normalPath(to);
        if (target === "" || target === from || model.changes[target])
          return model;
        const rest = without(model.changes, from);
        return {
          renameTo: "",
          renameFor: "",
          moved: { from, to: target },
          changes: {
            // A file that was new is only moved; one that exists goes.
            ...(sha === undefined ? rest : { ...rest, [from]: { sha, crlf } }),
            [target]: { text, crlf },
          },
        };
      },
    },
    head: ({ props }) => [
      Head.title(`Workspace · ${props.owner}/${props.name}`),
    ],
    view: (h, model) => {
      const { owner, name } = h.props;
      const dir = h.props.dir ?? "";
      const path = openPath(h.props);
      // A typed path that names a directory, not a file.
      const unnamed =
        h.props.new !== undefined &&
        (path === "" || h.props.new.trim().endsWith("/"));
      const repo = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value
        : null;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const branch = h.props.ref ?? repo?.defaultBranch;
      const link = (search: { dir?: string; path?: string }) =>
        AppRoute.Workspace.href({
          params: { owner, name },
          search: {
            ref: h.props.ref,
            dir: (search.dir ?? dir) || undefined,
            path: (search.path ?? path) || undefined,
          },
        });
      const here = link({});
      const changes = model.changes;
      const count = Object.keys(changes).length;

      const badge = (change: Change | undefined) =>
        change === undefined
          ? null
          : h.span
              .class("badge", `workspace-${kindOf(change)}`)
              .children(kindOf(change));

      // The directory listed, with this workspace's changes marked, and
      // its new files.
      const files = AsyncResult.match(h.queries.tree, {
        onInitial: () => loading(h, "files"),
        onFailure: (result) => failed(h, result, "directory", here),
        onSuccess: ({ value: tree }) => {
          const listed = new Set(tree.entries.map((entry) => entry.path));
          const added = Object.entries(changes)
            .filter(
              ([at, change]) =>
                change.sha === undefined &&
                parentOf(at) === dir &&
                !listed.has(at),
            )
            .map(([at]) => at);
          return h.nav
            .class("workspace-files")
            .attr("aria-label", "Files")
            .children(
              h.p
                .class("workspace-dir")
                .children(h.code(dir === "" ? "/" : `/${dir}`)),
              h.ul.children(
                dir === ""
                  ? null
                  : h.li
                      .key("..")
                      .children(
                        h.a
                          .attr("href", link({ dir: parentOf(dir) || "" }))
                          .children(".."),
                      ),
                tree.entries.map((entry) =>
                  h.li
                    .key(entry.path)
                    .class(entry.path === path ? "current" : "")
                    .children(
                      entry.type === "tree"
                        ? h.a
                            .attr("href", link({ dir: entry.path }))
                            .children(`${entry.name}/`)
                        : h.a
                            .attr("href", link({ path: entry.path }))
                            .attr(
                              "aria-current",
                              entry.path === path ? "page" : undefined,
                            )
                            .children(entry.name),
                      " ",
                      badge(changes[entry.path]),
                    ),
                ),
                added.map((at) =>
                  h.li
                    .key(at)
                    .class(at === path ? "current" : "")
                    .children(
                      h.a
                        .attr("href", link({ path: at }))
                        .children(at.slice(at.lastIndexOf("/") + 1)),
                      " ",
                      badge(changes[at]),
                    ),
                ),
              ),
            );
        },
      });

      // A new file: its path typed here opens it, empty.
      const newFile = h.form
        .attr("method", "get")
        .attr(
          "action",
          AppRoute.Workspace.href({ params: { owner, name }, search: {} }),
        )
        .class("workspace-open")
        .children(
          ...(h.props.ref === undefined
            ? []
            : [
                h.input.attrs({
                  type: "hidden",
                  name: "ref",
                  value: h.props.ref,
                }),
              ]),
          ...(dir === ""
            ? []
            : [h.input.attrs({ type: "hidden", name: "dir", value: dir })]),
          h.label.attr("for", "workspace-new-path").children("New file"),
          h.input.attrs({
            id: "workspace-new-path",
            name: "new",
            required: "",
            value: dir === "" ? "" : `${dir}/`,
            placeholder: "docs/notes.md",
          }),
          h.button.attr("type", "submit").children("Open"),
        );

      // The open file's editor.
      // The listed directory's paths: a rename onto one is refused.
      const listedPaths = new Set(
        AsyncResult.isSuccess(h.queries.tree)
          ? h.queries.tree.value.entries.map((entry) => entry.path)
          : [],
      );
      // The open file's editor: `loaded` is the file as the branch holds
      // it now (null when it does not exist).
      const editorFor = (
        loaded: { sha: string; saved: string; crlf: boolean } | null,
      ) => {
        const change = changes[path];
        const sha = change === undefined ? loaded?.sha : change.sha;
        const crlf =
          change === undefined ? (loaded?.crlf ?? false) : change.crlf;
        // Typing back to the saved text undoes a change only against the
        // version it was made to.
        const saved =
          loaded !== null && loaded.sha === sha ? loaded.saved : undefined;
        const notice =
          change === undefined
            ? null
            : change.sha === undefined
              ? loaded === null
                ? null
                : "A file already exists at this path on the branch, so this commit would be refused: rename yours to another path, or discard it."
              : loaded === null
                ? "This file was deleted on the branch since you changed it, so this commit would be refused: copy what you need and revert it."
                : loaded.sha !== change.sha
                  ? "This file was changed on the branch since you started, so this commit would be refused: copy your edits, revert, and apply them to the new version."
                  : null;
        const moved = model.moved;
        if (
          moved !== null &&
          moved.from === path &&
          (change === undefined ? sha === undefined : change.text === undefined)
        )
          return h.div
            .class("workspace-editor")
            .children(
              h.p.children(
                "Renamed to ",
                h.a
                  .attr(
                    "href",
                    link({ dir: parentOf(moved.to), path: moved.to }),
                  )
                  .children(h.code(moved.to)),
                ".",
              ),
            );
        if (change !== undefined && change.text === undefined)
          return h.div.class("workspace-editor").children(
            notice === null ? null : h.p.attr("role", "alert").children(notice),
            h.p.children(
              h.code(path),
              " will be deleted. ",
              h.button
                .attr("type", "button")
                .on("click", () => WorkspaceMessage.Reverted({ path }))
                .children("Keep it"),
            ),
          );
        const text = change?.text ?? saved ?? "";
        const renameTyped = model.renameFor === path ? model.renameTo : "";
        const renameTarget = normalPath(renameTyped);
        return h.div.class("workspace-editor").children(
          notice === null ? null : h.p.attr("role", "alert").children(notice),
          h.div.class("workspace-editor-bar").children(
            h.h3(h.code(path), " ", badge(change)),
            h.span.class("workspace-actions").children(
              h.label
                .attr("for", "workspace-rename")
                .class("visually-hidden")
                .children("Rename to"),
              h.input
                .attrs({
                  id: "workspace-rename",
                  placeholder: "Rename to…",
                  value: renameTyped,
                })
                .on("input", ({ value }) =>
                  WorkspaceMessage.RenameTyped({ path, value }),
                ),
              h.button
                .attr("type", "button")
                .attr(
                  "disabled",
                  renameTarget === "" ||
                    renameTarget === path ||
                    changes[renameTarget] !== undefined ||
                    listedPaths.has(renameTarget)
                    ? ""
                    : undefined,
                )
                .on("click", () =>
                  WorkspaceMessage.Renamed({
                    from: path,
                    sha,
                    to: renameTyped,
                    text,
                    crlf,
                  }),
                )
                .children("Rename"),
              sha === undefined
                ? null
                : h.button
                    .attr("type", "button")
                    .class("danger")
                    .on("click", () =>
                      WorkspaceMessage.Deleted({ path, sha, crlf }),
                    )
                    .children("Delete"),
              change === undefined
                ? null
                : h.button
                    .attr("type", "button")
                    .on("click", () => WorkspaceMessage.Reverted({ path }))
                    .children(sha === undefined ? "Discard" : "Revert"),
            ),
          ),
          h.label
            .attr("for", "workspace-text")
            .class("visually-hidden")
            .children(`Text of ${path}`),
          h.textarea
            .attrs({ id: "workspace-text", rows: "28", spellcheck: "false" })
            .value(text)
            .onMount(
              RestoreText({ text }).pipe(Mount.map(() => Component.noop)),
            )
            .on("input", ({ value }) =>
              WorkspaceMessage.Edited({ path, sha, crlf, saved, value }),
            ),
        );
      };

      const editor = unnamed
        ? h.div
            .class("workspace-editor")
            .children(
              h.p
                .attr("role", "alert")
                .children("Type a file's name, not a directory's."),
            )
        : path === ""
          ? h.div
              .class("workspace-editor", "muted")
              .children(
                h.p(
                  "Open a file from the list, or write a new one: edit as many as you like, then commit them together.",
                ),
              )
          : AsyncResult.match(h.queries.blob, {
              onInitial: () => loading(h, "file"),
              onFailure: (result) => {
                const error = Option.getOrUndefined(AsyncResult.error(result));
                // No such file on the branch: a new one.
                return error?.status === 404
                  ? editorFor(null)
                  : failed(h, result, "file", here);
              },
              onSuccess: ({ value: blob }: { value: Blob }) => {
                const reason = uneditable(blob);
                if (reason === null) {
                  const saved = blob.text ?? "";
                  return editorFor({
                    sha: blob.oid,
                    saved: saved.replace(/\r\n/g, "\n"),
                    crlf: saved.includes("\r\n"),
                  });
                }
                return h.div.class("workspace-editor").children(
                  h.p.class("muted").children(reason),
                  REGULAR_FILE.test(blob.mode) && blob.branch
                    ? changes[path]?.text === undefined &&
                      changes[path] !== undefined
                      ? h.p.children(
                          "It will be deleted. ",
                          h.button
                            .attr("type", "button")
                            .on("click", () =>
                              WorkspaceMessage.Reverted({ path }),
                            )
                            .children("Keep it"),
                        )
                      : h.button
                          .attr("type", "button")
                          .class("danger")
                          .on("click", () =>
                            WorkspaceMessage.Deleted({
                              path,
                              sha: blob.oid,
                              crlf: false,
                            }),
                          )
                          .children("Delete")
                    : null,
                );
              },
            });

      // Every change, and the commit.
      const commit = (branchName: string) => {
        const list = Object.entries(changes).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        return h.aside.class("workspace-changes").children(
          h.h3(
            count === 0
              ? "No changes"
              : `${count} changed file${count === 1 ? "" : "s"}`,
          ),
          count === 0
            ? null
            : h.ul.children(
                list.map(([at, change]) =>
                  h.li.key(at).children(
                    badge(change),
                    " ",
                    h.a
                      .attr("href", link({ dir: parentOf(at), path: at }))
                      .children(at),
                    " ",
                    h.button
                      .attr("type", "button")
                      .class("small")
                      .attr("aria-label", `Revert ${at}`)
                      .on("click", () =>
                        WorkspaceMessage.Reverted({ path: at }),
                      )
                      .children("Revert"),
                  ),
                ),
              ),
          count > MAX_WORKSPACE_CHANGES
            ? h.p
                .attr("role", "alert")
                .children(
                  `A commit from here changes at most ${MAX_WORKSPACE_CHANGES} files.`,
                )
            : null,
          h.label
            .attr("for", "workspace-message")
            .children("Commit message (optional)"),
          h.input.attrs({
            id: "workspace-message",
            name: "message",
            placeholder:
              count === 0
                ? "Describe the change"
                : count === 1
                  ? `Update ${list[0]![0]}`
                  : `Update ${count} files`,
          }),
          h.button
            .class("primary")
            .attr("type", "submit")
            .attr(
              "disabled",
              count === 0 || count > MAX_WORKSPACE_CHANGES ? "" : undefined,
            )
            .children(`Commit to ${branchName}`),
        );
      };

      const body = (csrf: string, branchName: string) =>
        writeForm(
          h,
          `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/workspace`,
          csrf,
          h.input.attrs({ type: "hidden", name: "branch", value: branchName }),
          h.input.attrs({
            type: "hidden",
            name: "changes",
            "aria-hidden": "true",
            value: JSON.stringify(commitList(changes)),
          }),
          // The model's own shape, which the tab keeps.
          h.input
            .attrs({
              type: "hidden",
              "aria-hidden": "true",
              value: JSON.stringify(changes),
            })
            .onMount(
              WorkspaceDraft({
                key: draftKey(owner, name, branchName),
                done: h.props.done ?? "",
              }).pipe(Mount.map(() => Component.noop)),
            )
            .on("input", ({ value }) => WorkspaceMessage.Restored({ value })),
          h.div.class("workspace").children(files, editor, commit(branchName)),
        );

      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.h2("Workspace"),
        branch === undefined
          ? null
          : h.p.class("muted").children("On branch ", h.code(branch)),
        h.props.done === undefined
          ? null
          : h.p
              .class("workspace-done")
              .attr("role", "status")
              .children(
                "Committed ",
                h.a
                  .attr(
                    "href",
                    AppRoute.Commit.href({
                      params: { owner, name, sha: h.props.done },
                    }),
                  )
                  .children(h.code(h.props.done.slice(0, 7))),
                ".",
              ),
        formError(h, h.props.error),
        AsyncResult.isFailure(h.queries.repo)
          ? failed(h, h.queries.repo, "repository", here)
          : AsyncResult.isInitial(h.queries.session) ||
              repo === null ||
              branch === undefined
            ? loading(h, "workspace")
            : session === null
              ? h.p(
                  h.a
                    .attr(
                      "href",
                      AppRoute.Login.href({ search: { next: here } }),
                    )
                    .children("Sign in"),
                  " to write files.",
                )
              : !writes(session, repo.yourRole)
                ? h.p
                    .class("muted")
                    .children(
                      "Only writers, signed in with a token that writes, can change files.",
                    )
                : AsyncResult.isSuccess(h.queries.tree) &&
                    !h.queries.tree.value.branch
                  ? h.p
                      .class("muted")
                      .children("Files can be written only to a branch.")
                  : AsyncResult.isSuccess(h.queries.tree) &&
                      h.queries.tree.value.commit === null
                    ? h.p
                        .class("muted")
                        .children(
                          "This repository is empty: push a branch first.",
                        )
                    : [newFile, body(session.csrf, branch)],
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
