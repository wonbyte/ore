// One file at a ref: its text, or why it is not shown.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetBlob, GetRepo } from "../api";
import { MAX_BLAME_BYTES } from "../../catalog/limits";
import { AppRoute } from "../routes";
import { REGULAR_FILE, uneditable } from "./FileEdit";
import { highlight } from "../highlight";
import {
  codeTokens,
  failed,
  formError,
  loading,
  repoHeader,
  writeForm,
  writes,
} from "../views";

// Files longer than this are shown as one block, without line links: a
// page of tens of thousands of elements is slow to render and to read.
export const MAX_NUMBERED_LINES = 5000;

// A text file's lines, each with a link to itself (#L<n>), which the
// page highlights and scrolls to, as search results and blame link.
function numbered<Msg>(h: Html.H<Msg>, path: string, text: string) {
  // Counted before tokenizing: a long file is shown plain, untokenized.
  let count = text.endsWith("\n") ? 0 : 1;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1))
    count += 1;
  if (text === "" || count > MAX_NUMBERED_LINES)
    return h.pre.class("text").children(h.code(text));
  return h.div.class("diff", "file").children(
    highlight(path, text).map((tokens, index) =>
      h.div
        .key(String(index))
        .class("line")
        .attr("id", `L${index + 1}`)
        .children(
          h.a
            .class("ln")
            .attr("href", `#L${index + 1}`)
            .children(String(index + 1)),
          h.span.class("code").children(...codeTokens(h, tokens)),
        ),
    ),
  );
}

export const BlobPage = Html.component({
  name: "BlobPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    ref: Schema.optional(Schema.String),
    path: Schema.String,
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
    blob: {
      query: GetBlob,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        ref: props.ref,
        path: props.path,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`${props.path} · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, ref, path } = h.props;
      const at = path.lastIndexOf("/");
      const dir = at === -1 ? undefined : path.slice(0, at);
      // Writers edit a text file in place (on a branch: the API refuses
      // anything else).
      const writer =
        AsyncResult.isSuccess(h.queries.session) &&
        AsyncResult.isSuccess(h.queries.repo) &&
        writes(h.queries.session.value, h.queries.repo.value.yourRole);
      const editable =
        writer &&
        AsyncResult.isSuccess(h.queries.blob) &&
        uneditable(h.queries.blob.value) === null;
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        formError(h, h.props.error),
        h.p.class("crumbs").children(
          h.a
            .attr(
              "href",
              AppRoute.Tree.href({
                params: { owner, name },
                search: { ref, path: dir },
              }),
            )
            .children(dir ?? name),
          ` / ${path.slice(at + 1)}`,
          " · ",
          h.a
            .attr(
              "href",
              AppRoute.Commits.href({
                params: { owner, name },
                search: { ref, path },
              }),
            )
            .children("History"),
          // Blame reads text files up to its own limit.
          AsyncResult.isSuccess(h.queries.blob) &&
            h.queries.blob.value.type === "blob" &&
            h.queries.blob.value.binary === false &&
            (h.queries.blob.value.size ?? Infinity) <= MAX_BLAME_BYTES
            ? [
                " · ",
                h.a
                  .attr(
                    "href",
                    AppRoute.Blame.href({
                      params: { owner, name },
                      search: { ref, path },
                    }),
                  )
                  .children("Blame"),
              ]
            : null,
          editable
            ? [
                " · ",
                h.a
                  .attr(
                    "href",
                    AppRoute.FileEdit.href({
                      params: { owner, name },
                      search: { ref, path },
                    }),
                  )
                  .children("Edit"),
              ]
            : null,
        ),
        AsyncResult.match(h.queries.blob, {
          onInitial: () => loading(h, "file"),
          onFailure: (result) =>
            failed(
              h,
              result,
              "file",
              AppRoute.Blob.href({
                params: { owner, name },
                search: { ref, path },
              }),
            ),
          onSuccess: ({ value: blob }) =>
            blob.type === "symlink" && blob.text !== undefined
              ? h.p("Symbolic link to ", h.code(blob.text))
              : blob.type !== "blob"
                ? h.p
                    .class("muted")
                    .children(`${path} is a ${blob.type}, not a file.`)
                : blob.binary === true
                  ? h.p
                      .class("muted")
                      .children(`Binary file, ${blob.size ?? 0} bytes.`)
                  : blob.text === undefined
                    ? h.p
                        .class("muted")
                        .children(
                          `This file is too large to show (${blob.size ?? 0} bytes).`,
                        )
                    : numbered(h, path, blob.text),
        }),
        // Writers delete a regular file from a branch, as one commit.
        writer &&
          AsyncResult.isSuccess(h.queries.session) &&
          h.queries.session.value !== null &&
          AsyncResult.isSuccess(h.queries.blob) &&
          h.queries.blob.value.branch &&
          REGULAR_FILE.test(h.queries.blob.value.mode)
          ? h.details.class("danger-zone").children(
              h.summary("Delete this file"),
              writeForm(
                h,
                `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/files/delete`,
                h.queries.session.value.csrf,
                h.input.attrs({
                  type: "hidden",
                  name: "branch",
                  value: h.queries.blob.value.ref,
                }),
                h.input.attrs({ type: "hidden", name: "path", value: path }),
                // The version deleted: a newer one is not.
                h.input.attrs({
                  type: "hidden",
                  name: "sha",
                  value: h.queries.blob.value.oid,
                }),
                h.label
                  .attr("for", "delete-message")
                  .children("Commit message (optional)"),
                h.input.attrs({
                  id: "delete-message",
                  name: "message",
                  placeholder: `Delete ${path}`,
                }),
                h.button
                  .attr("type", "submit")
                  .children(`Delete from ${h.queries.blob.value.ref}`),
              ),
            )
          : null,
      );
    },
  })
  .pipe(
    Component.provide([CurrentSession.layer, GetRepo.layer, GetBlob.layer]),
  );
