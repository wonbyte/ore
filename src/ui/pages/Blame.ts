// Who last changed each line of a file: consecutive lines from one commit
// share a row heading with the commit, its author and date.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetBlame, GetRepo } from "../api";
import { AppRoute } from "../routes";
import { MAX_NUMBERED_LINES } from "./Blob";
import { highlight } from "../highlight";
import { codeTokens, failed, isoTime, loading, repoHeader } from "../views";

export const BlamePage = Html.component({
  name: "BlamePage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    ref: Schema.optional(Schema.String),
    path: Schema.String,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    blame: {
      query: GetBlame,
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
      Head.title(`Blame · ${props.path} · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, ref, path } = h.props;
      const here = AppRoute.Blame.href({
        params: { owner, name },
        search: { ref, path },
      });
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.p.class("crumbs").children(
          "Blame of ",
          h.a
            .attr(
              "href",
              AppRoute.Blob.href({
                params: { owner, name },
                search: { ref, path },
              }),
            )
            .children(h.code(path)),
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
        ),
        AsyncResult.match(h.queries.blame, {
          onInitial: () => loading(h, "blame"),
          onFailure: (result) => failed(h, result, "blame", here),
          onSuccess: ({ value }) => {
            // The whole file at once, so comments and strings that span
            // lines keep their colors across ranges.
            // The final newline keeps one token line per line, a last blank
            // one included.
            const tokens = highlight(path, `${value.lines.join("\n")}\n`);
            return [
              value.complete
                ? null
                : h.p
                    .class("muted")
                    .children(
                      "Older history was not followed all the way: the earliest lines shown may be older than their commit.",
                    ),
              value.lines.length === 0
                ? h.p.class("muted").children("This file is empty.")
                : h.table.class("blame").children(
                    h.tbody(
                      value.ranges.map((range) => {
                        const commit = value.commits[range.commit];
                        const lines = tokens.slice(
                          range.start - 1,
                          range.start - 1 + range.count,
                        );
                        return h.tr(
                          h.td.class("who").children(
                            h.div.children(
                              h.a
                                .attr(
                                  "href",
                                  AppRoute.Commit.href({
                                    params: { owner, name, sha: range.commit },
                                  }),
                                )
                                .attr("title", commit?.summary ?? "")
                                .children(h.code(range.commit.slice(0, 7))),
                              " ",
                              commit?.author.name ?? "",
                              commit === undefined || commit.authoredAt === 0
                                ? null
                                : [
                                    " ",
                                    h.time
                                      .attr(
                                        "datetime",
                                        isoTime(commit.authoredAt),
                                      )
                                      .children(
                                        isoTime(commit.authoredAt).slice(0, 10),
                                      ),
                                  ],
                            ),
                          ),
                          h.td.class("lines").children(
                            // Each number links to its line in the file as
                            // of the commit whose version is blamed (not the
                            // range's commit, where the numbers differ),
                            // where the file page has line anchors.
                            h.pre.children(
                              Array.from({ length: range.count }, (_, i) => [
                                ...(i === 0 ? [] : ["\n"]),
                                h.a
                                  .attr(
                                    "href",
                                    `${AppRoute.Blob.href({
                                      params: { owner, name },
                                      search: { ref: value.commit, path },
                                    })}${
                                      value.lines.length <= MAX_NUMBERED_LINES
                                        ? `#L${range.start + i}`
                                        : ""
                                    }`,
                                  )
                                  .children(String(range.start + i)),
                              ]).flat(),
                            ),
                          ),
                          h.td
                            .class("text")
                            .children(
                              h.pre.children(
                                h.code(
                                  lines.flatMap((line, i) => [
                                    ...(i === 0 ? [] : ["\n"]),
                                    ...codeTokens(h, line),
                                  ]),
                                ),
                              ),
                            ),
                        );
                      }),
                    ),
                  ),
            ];
          },
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetBlame.layer]));
