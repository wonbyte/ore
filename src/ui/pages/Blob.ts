// One file at a ref: its text, or why it is not shown.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetBlob, GetRepo } from "../api";
import { AppRoute } from "../routes";
import { administers, failed, loading, repoHeader, writes } from "../views";

export const BlobPage = Html.component({
  name: "BlobPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    ref: Schema.optional(Schema.String),
    path: Schema.String,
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
        h.queries.blob.value.type === "blob" &&
        h.queries.blob.value.text !== undefined &&
        h.queries.blob.value.binary !== true;
      return h.section(
        repoHeader(h, owner, name, "code", administers(h.queries.repo)),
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
                    : h.pre.class("text").children(h.code(blob.text)),
        }),
      );
    },
  })
  .pipe(
    Component.provide([CurrentSession.layer, GetRepo.layer, GetBlob.layer]),
  );
