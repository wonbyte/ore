// Uploading files to a directory of a branch: the files go in one
// multipart form post (src/api/forms.ts uploadFiles), which commits them
// through the branch's rules like any push. A file that is there already
// is replaced.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetRepo, GetTree } from "../api";
import { AppRoute } from "../routes";
import { failed, formError, loading, repoHeader, writes } from "../views";

export const UploadPage = Html.component({
  name: "UploadPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    // A branch; the default branch when absent.
    ref: Schema.optional(Schema.String),
    dir: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    // Whether the ref is a branch with commits.
    root: {
      query: GetTree,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        ref: props.ref,
        path: "",
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Upload files · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      const dir = (h.props.dir ?? "").replace(/^\/+|\/+$/g, "");
      const repo = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value
        : null;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const branch = h.props.ref ?? repo?.defaultBranch;
      const here = AppRoute.FileUpload.href({
        params: { owner, name },
        search: { ref: h.props.ref, dir: dir || undefined },
      });
      const cancel = AppRoute.Tree.href({
        params: { owner, name },
        search: { ref: h.props.ref, path: dir || undefined },
      });
      const form = (csrf: string, onBranch: string) =>
        h.form
          .class("write upload")
          .attrs({
            method: "post",
            // The page's own address: a sign-in that the post needs comes
            // back here without the body being read.
            action: here,
            enctype: "multipart/form-data",
          })
          .children(
            h.input.attrs({ type: "hidden", name: "csrf", value: csrf }),
            h.input.attrs({ type: "hidden", name: "branch", value: onBranch }),
            h.label.attr("for", "upload-dir").children("Into the directory"),
            h.input.attrs({
              id: "upload-dir",
              name: "dir",
              value: dir,
              placeholder: "the top of the repository",
              autocomplete: "off",
              spellcheck: "false",
            }),
            h.label
              .class("dropzone")
              .attr("for", "upload-files")
              .children(
                h.strong("Drop files here, or choose them"),
                h.span
                  .class("muted")
                  .children(
                    "Up to 100 files and 10 MB in all. A file with the same name is replaced.",
                  ),
                // What is chosen, filled in by ui/upload.ts.
                h.span
                  .class("chosen")
                  .attrs({ "data-chosen": "", "aria-live": "polite" }),
                h.input.attrs({
                  id: "upload-files",
                  name: "files",
                  type: "file",
                  multiple: "",
                  required: "",
                }),
              ),
            h.label
              .attr("for", "upload-message")
              .children("Commit message (optional)"),
            h.input.attrs({
              id: "upload-message",
              name: "message",
              placeholder: "Upload files",
              autocomplete: "off",
            }),
            h.p(
              h.button
                .class("primary")
                .attr("type", "submit")
                .children(`Commit to ${onBranch}`),
              " ",
              h.a.attr("href", cancel).children("Cancel"),
            ),
          );
      const gate = (onBranch: string) =>
        AsyncResult.isInitial(h.queries.session) || repo === null
          ? loading(h, "upload form")
          : session === null
            ? h.p(
                h.a
                  .attr("href", AppRoute.Login.href({ search: { next: here } }))
                  .children("Sign in"),
                " to upload files.",
              )
            : !writes(session, repo.yourRole)
              ? h.p
                  .class("muted")
                  .children(
                    "Only writers, signed in with a token that writes, can upload files.",
                  )
              : form(session.csrf, onBranch);
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.h2("Upload files"),
        branch === undefined
          ? null
          : h.p
              .class("muted")
              .children(
                "On branch ",
                h.code(branch),
                ...(dir === "" ? [] : [" in ", h.code(`${dir}/`)]),
              ),
        formError(h, h.props.error),
        AsyncResult.isFailure(h.queries.repo)
          ? failed(h, h.queries.repo, "repository", here)
          : AsyncResult.match(h.queries.root, {
              onInitial: () => loading(h, "branch"),
              onFailure: (result) => failed(h, result, "branch", here),
              onSuccess: ({ value: root }) =>
                !root.branch || branch === undefined
                  ? h.p
                      .class("muted")
                      .children("Files can be uploaded only to a branch.")
                  : root.commit === null
                    ? h.p
                        .class("muted")
                        .children(
                          "This repository is empty: push a branch first.",
                        )
                    : gate(branch),
            }),
      );
    },
  })
  .pipe(
    Component.provide([CurrentSession.layer, GetRepo.layer, GetTree.layer]),
  );
