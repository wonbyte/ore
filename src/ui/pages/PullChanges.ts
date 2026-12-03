// A pull request's commits and the files it changes, with their patches:
// the "three-dot" diff the API computes (what the head changed since it
// forked from the base). Commits show their author's name, never their
// email address.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetPullCommits, GetPullFiles, GetRepo } from "../api";
import type { PullFile } from "../domain";
import { AppRoute } from "../routes";
import { administers, failed, loading, pullTabs, repoHeader } from "../views";

const Props = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  number: Schema.Number,
});

const OMITTED: Record<string, string> = {
  too_large: "This diff is too large to show.",
  binary: "Binary file.",
  submodule: "A submodule.",
  unavailable: "This file could not be read.",
};

// A commit's time, from Unix seconds.
function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function lineClass(line: string): string | undefined {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  if (line.startsWith("\\")) return "note";
  return undefined;
}

function fileView<Msg>(h: Html.H<Msg>, file: PullFile, index: number) {
  const counts =
    file.additions === undefined
      ? ""
      : ` +${file.additions} −${file.deletions ?? 0}`;
  return h.li
    .key(file.path)
    .attr("id", `file-${index}`)
    .children(
      h.p(
        h.span.class("badge", `file-${file.status}`).children(file.status),
        " ",
        h.code(file.path),
        h.span.class("muted").children(counts),
      ),
      // An empty patch: only the mode changed, or an empty file came
      // or went.
      file.patch === undefined || file.patch === ""
        ? h.p
            .class("muted")
            .children(
              (file.patchOmitted !== undefined && OMITTED[file.patchOmitted]) ||
                (file.patch === ""
                  ? "No lines changed."
                  : "This diff was not loaded."),
            )
        : h.pre.class("diff").children(
            ...file.patch
              .replace(/\n$/, "")
              .split("\n")
              .map((line, i) =>
                h.span
                  .key(String(i))
                  .class(lineClass(line))
                  .children(`${line}\n`),
              ),
          ),
    );
}

export const PullFilesPage = Html.component({
  name: "PullFilesPage",
  props: Props,
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    files: {
      query: GetPullFiles,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Files · #${props.number} · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, number } = h.props;
      return h.section(
        repoHeader(h, owner, name, "pulls", administers(h.queries.repo)),
        pullTabs(h, owner, name, number, "files"),
        AsyncResult.match(h.queries.files, {
          onInitial: () => loading(h, "changes"),
          onFailure: (result) =>
            failed(
              h,
              result,
              "pull request",
              AppRoute.PullFiles.href({ params: { owner, name, number } }),
            ),
          onSuccess: ({ value }) => {
            const uncounted = value.files.some(
              (file) => file.additions === undefined,
            );
            const added = value.files.reduce(
              (sum, file) => sum + (file.additions ?? 0),
              0,
            );
            const deleted = value.files.reduce(
              (sum, file) => sum + (file.deletions ?? 0),
              0,
            );
            return [
              h.p
                .class("muted")
                .children(
                  `${value.files.length} file(s) changed, +${added} −${deleted}`,
                  uncounted ? " (not counting files without a diff)" : "",
                  value.truncated
                    ? "; more files changed than are listed."
                    : "",
                ),
              value.files.length === 0
                ? null
                : h.ol
                    .class("files diffs")
                    .children(
                      ...value.files.map((file, i) => fileView(h, file, i)),
                    ),
            ];
          },
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetPullFiles.layer]));

export const PullCommitsPage = Html.component({
  name: "PullCommitsPage",
  props: Props,
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    commits: {
      query: GetPullCommits,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Commits · #${props.number} · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, number } = h.props;
      return h.section(
        repoHeader(h, owner, name, "pulls", administers(h.queries.repo)),
        pullTabs(h, owner, name, number, "commits"),
        AsyncResult.match(h.queries.commits, {
          onInitial: () => loading(h, "commits"),
          onFailure: (result) =>
            failed(
              h,
              result,
              "pull request",
              AppRoute.PullCommits.href({ params: { owner, name, number } }),
            ),
          onSuccess: ({ value }) => [
            value.commits.length === 0
              ? h.p.class("muted").children("No commits.")
              : h.ol.class("list").children(
                  ...value.commits.map((commit) =>
                    h.li.key(commit.hash).children(
                      h.a
                        .attr(
                          "href",
                          AppRoute.Tree.href({
                            params: { owner, name },
                            search: { ref: commit.hash },
                          }),
                        )
                        .children(
                          commit.message.split("\n")[0]?.trim() ||
                            "(no message)",
                        ),
                      h.p
                        .class("muted")
                        .children(
                          h.code(commit.hash.slice(0, 7)),
                          ` · ${commit.author.name} · `,
                          h.time
                            .attr("datetime", isoTime(commit.authoredAt))
                            .children(
                              `${isoTime(commit.authoredAt).slice(0, 10)} UTC`,
                            ),
                        ),
                    ),
                  ),
                ),
            value.truncated
              ? h.p
                  .class("muted")
                  .children(
                    `Only the first ${value.commits.length} commits are shown.`,
                  )
              : null,
          ],
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetPullCommits.layer]));
