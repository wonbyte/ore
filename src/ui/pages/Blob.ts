// One file at a ref: its text, or why it is not shown.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetBlob, GetRepo, RepoSymbols } from "../api";
import type { ApiError, Symbols } from "../domain";
import type { Token } from "../highlight";
import { isSymbol } from "../../search/symbols";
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

// A line's tokens, with each function and type name a link that shows
// where it is defined and used (code navigation).
function navigable<Msg>(
  h: Html.H<Msg>,
  tokens: readonly Token[],
  symbolHref: (name: string) => string,
) {
  return tokens.map((token) => {
    if (token.kind !== "function" && token.kind !== "type")
      return codeTokens(h, [token])[0];
    // A Rust macro call is marked with its `!`; the macro is the name.
    const symbol = token.text.endsWith("!")
      ? token.text.slice(0, -1)
      : token.text;
    return isSymbol(symbol)
      ? h.a
          .class(`tok-${token.kind}`, "sym")
          .attr("href", symbolHref(symbol))
          .children(token.text)
      : codeTokens(h, [token])[0];
  });
}

// A text file's lines, each with a link to itself (#L<n>), which the
// page highlights and scrolls to, as search results and blame link.
function numbered<Msg>(
  h: Html.H<Msg>,
  path: string,
  text: string,
  symbolHref: (name: string) => string,
) {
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
          h.span.class("code").children(...navigable(h, tokens, symbolHref)),
        ),
    ),
  );
}

// Where the name is defined and used: from the code index, which holds
// the default branch's latest commit; elsewhere, a search for it.
function symbolPanel<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  ref: string | undefined,
  path: string,
  symbol: string,
  result: AsyncResult.AsyncResult<Symbols, ApiError>,
) {
  const close = AppRoute.Blob.href({
    params: { owner, name },
    search: { ref, path },
  });
  const at = (entry: { path: string; line: number }) =>
    `${AppRoute.Blob.href({
      params: { owner, name },
      search: { ref, path: entry.path, symbol },
    })}#L${entry.line}`;
  const search = AppRoute.Search.href({
    params: { owner, name },
    search: { q: symbol, ref },
  });
  return h.aside
    .class("symbols")
    .attr("aria-labelledby", "symbols-title")
    .children(
      h.header
        .class("symbols-head")
        .children(
          h.h2.id("symbols-title").children(h.code(symbol)),
          h.a
            .class("symbols-close")
            .attr("href", close)
            .attr("aria-label", "Close code navigation")
            .children("×"),
        ),
      AsyncResult.match(result, {
        onInitial: () => loading(h, `where ${symbol} is defined`),
        onFailure: (failure) =>
          failed(h, failure, `where ${symbol} is defined`, close),
        onSuccess: ({ value }) =>
          !value.indexed
            ? h.p
                .class("muted")
                .children(
                  "Code navigation reads the code index, which holds the default branch's latest commit, and it does not hold this one yet. ",
                  h.a.attr("href", search).children(`Search for ${symbol}`),
                  " instead.",
                )
            : [
                h.h3(
                  value.definitions.length === 1
                    ? "Definition"
                    : `Definitions (${value.definitions.length})`,
                ),
                value.definitions.length === 0
                  ? h.p.class("muted").children("No definition found.")
                  : h.ul
                      .class("symbol-list")
                      .children(
                        ...value.definitions.map((entry) =>
                          h.li
                            .key(`${entry.path}:${entry.line}`)
                            .children(
                              h.a
                                .attr("href", at(entry))
                                .children(
                                  h.span
                                    .class("symbol-path")
                                    .children(entry.path),
                                  h.span
                                    .class("symbol-line")
                                    .children(`:${entry.line}`),
                                  " ",
                                  h.span.class("badge").children(entry.kind),
                                ),
                              h.code.class("symbol-text").children(entry.text),
                            ),
                        ),
                      ),
                h.h3(
                  `References (${value.references.length}${value.truncated ? "+" : ""})`,
                ),
                value.references.length === 0
                  ? h.p.class("muted").children("No other uses found.")
                  : h.ul
                      .class("symbol-list")
                      .children(
                        ...value.references.map((entry) =>
                          h.li
                            .key(`${entry.path}:${entry.line}`)
                            .children(
                              h.a
                                .attr("href", at(entry))
                                .children(
                                  h.span
                                    .class("symbol-path")
                                    .children(entry.path),
                                  h.span
                                    .class("symbol-line")
                                    .children(`:${entry.line}`),
                                ),
                              h.code.class("symbol-text").children(entry.text),
                            ),
                        ),
                      ),
                value.truncated
                  ? h.p
                      .class("muted")
                      .children(
                        "Not every use is listed. ",
                        h.a
                          .attr("href", search)
                          .children(`Search for ${symbol}`),
                        " to see them all.",
                      )
                  : null,
                h.p
                  .class("muted symbols-note")
                  .children(
                    "Found by name, not by type: a name defined in more than one place shows each.",
                  ),
              ],
      }),
    );
}

export const BlobPage = Html.component({
  name: "BlobPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    ref: Schema.optional(Schema.String),
    path: Schema.String,
    symbol: Schema.optional(Schema.String),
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
    // Only for a name to navigate.
    symbols: {
      query: RepoSymbols,
      args: ({ props }) =>
        props.symbol === undefined || !isSymbol(props.symbol)
          ? undefined
          : {
              owner: props.owner,
              name: props.name,
              symbol: props.symbol,
              ref: props.ref,
            },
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
        h.props.symbol !== undefined && isSymbol(h.props.symbol)
          ? symbolPanel(
              h,
              owner,
              name,
              ref,
              path,
              h.props.symbol,
              h.queries.symbols,
            )
          : null,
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
                " · ",
                h.a
                  .attr(
                    "href",
                    AppRoute.Workspace.href({
                      params: { owner, name },
                      search: {
                        ref,
                        dir: path.includes("/")
                          ? path.slice(0, path.lastIndexOf("/"))
                          : undefined,
                        path,
                      },
                    }),
                  )
                  .children("Open in workspace"),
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
                    : numbered(h, path, blob.text, (symbol) =>
                        AppRoute.Blob.href({
                          params: { owner, name },
                          search: { ref, path, symbol },
                        }),
                      ),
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
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      GetBlob.layer,
      RepoSymbols.layer,
    ]),
  );
