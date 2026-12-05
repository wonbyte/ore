// Searching a repository's files: a plain GET form (it works before the
// script loads) and the files whose path or lines hold the text.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetRepo, SearchCode } from "../api";
import { AppRoute } from "../routes";
import { MAX_NUMBERED_LINES } from "./Blob";
import { highlightLines } from "../highlight";
import { codeTokens, failed, loading, repoHeader } from "../views";

export const SearchPage = Html.component({
  name: "SearchPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    q: Schema.optional(Schema.String),
    ref: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
    sensitive: Schema.Boolean,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    // Only once there is something to look for.
    results: {
      query: SearchCode,
      args: ({ props }) =>
        props.q === undefined
          ? undefined
          : {
              owner: props.owner,
              name: props.name,
              q: props.q,
              ref: props.ref,
              path: props.path,
              case: props.sensitive ? "sensitive" : undefined,
            },
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(
        props.q === undefined
          ? `Search · ${props.owner}/${props.name}`
          : `${props.q} · Search · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h) => {
      const { owner, name, q, ref, path, sensitive } = h.props;
      const here = AppRoute.Search.href({
        params: { owner, name },
        search: {
          q,
          ref,
          path,
          case: sensitive ? "sensitive" : undefined,
        },
      });
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.h2("Search"),
        h.form
          .attrs({
            method: "get",
            action: AppRoute.Search.href({
              params: { owner, name },
              search: {},
            }),
            role: "search",
          })
          .class("filter-form")
          .children(
            h.div(
              h.label.attr("for", "search-q").children("Text"),
              h.input.attrs({
                id: "search-q",
                "data-hotkey": "/",
                name: "q",
                value: q ?? "",
                required: "",
                minlength: "2",
                maxlength: "200",
                placeholder: "text to find in paths and files",
              }),
            ),
            h.div(
              h.label.attr("for", "search-ref").children("Ref"),
              h.input.attrs({
                id: "search-ref",
                name: "ref",
                value: ref ?? "",
                placeholder: "default branch",
              }),
            ),
            h.div(
              h.label.attr("for", "search-path").children("Under"),
              h.input.attrs({
                id: "search-path",
                name: "path",
                value: path ?? "",
                placeholder: "whole tree",
              }),
            ),
            h.label.class("check").children(
              h.input.attrs({
                type: "checkbox",
                name: "case",
                value: "sensitive",
                ...(sensitive ? { checked: "" } : {}),
              }),
              " Match case",
            ),
            h.button.attr("type", "submit").children("Search"),
          ),
        q === undefined
          ? h.p
              .class("muted")
              .children(
                "Finds text in file paths and in the lines of text files at a ref; regular expressions are not supported.",
              )
          : AsyncResult.match(h.queries.results, {
              onInitial: () => loading(h, "results"),
              onFailure: (result) => failed(h, result, "results", here),
              onSuccess: ({ value }) => [
                h.p
                  .class("muted")
                  .children(
                    value.results.length === 0
                      ? "No files match"
                      : `${value.results.length} file${value.results.length === 1 ? "" : "s"} match`,
                    " at ",
                    h.span.class("badge").children(value.ref),
                    value.truncated
                      ? "; the search stopped before the end of the tree."
                      : ".",
                    value.skipped > 0
                      ? ` ${value.skipped} file${value.skipped === 1 ? " was" : "s were"} matched by path only (too large, or past what one search reads).`
                      : null,
                  ),
                h.ol.class("search-results").children(
                  value.results.map((result) =>
                    h.li(
                      h.p.children(
                        h.a
                          .attr(
                            "href",
                            AppRoute.Blob.href({
                              params: { owner, name },
                              // The commit searched: the lines matched
                              // there, whatever the branch holds now.
                              search: {
                                ref: value.commit ?? value.ref,
                                path: result.path,
                              },
                            }),
                          )
                          .children(h.code(result.path)),
                        result.count > result.lines.length
                          ? h.span
                              .class("muted")
                              .children(` · ${result.count} lines`)
                          : null,
                      ),
                      result.lines.length === 0
                        ? null
                        : h.div
                            .class("diff")
                            .attr(
                              "style",
                              `--ln-digits: ${String(Math.max(...result.lines.map((line) => line.line))).length}`,
                            )
                            .children(
                              result.lines.map((line) =>
                                h.div
                                  .key(String(line.line))
                                  .class("line")
                                  .children(
                                    h.a
                                      .class("ln")
                                      .attr(
                                        "href",
                                        `${AppRoute.Blob.href({
                                          params: { owner, name },
                                          search: {
                                            ref: value.commit ?? value.ref,
                                            path: result.path,
                                          },
                                        })}${
                                          // Only where the file page has
                                          // line anchors.
                                          (result.lineCount ?? Infinity) <=
                                          MAX_NUMBERED_LINES
                                            ? `#L${line.line}`
                                            : ""
                                        }`,
                                      )
                                      .children(String(line.line)),
                                    h.span
                                      .class("code")
                                      .children(
                                        ...codeTokens(
                                          h,
                                          highlightLines(result.path, [
                                            line.text,
                                          ])[0] ?? [],
                                        ),
                                      ),
                                  ),
                              ),
                            ),
                    ),
                  ),
                ),
              ],
            }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, SearchCode.layer]));
