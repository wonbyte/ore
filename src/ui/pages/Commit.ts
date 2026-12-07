// One commit: its message, author, parents, checks and the changes it
// made to its first parent (all of its files for a root commit).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CommitChecksQuery, GetCommit, GetRepo } from "../api";
import { AppRoute } from "../routes";
import {
  failed,
  isoTime,
  loading,
  repoHeader,
  verificationBadge,
  verificationText,
} from "../views";
import { checkList } from "./Checks";
import { plainDiffFile } from "./PullChanges";

export const CommitPage = Html.component({
  name: "CommitPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    sha: Schema.String,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    commit: {
      query: GetCommit,
      args: ({ props }) => props,
    },
    checks: {
      query: CommitChecksQuery,
      args: ({ props }) => props,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(
        `Commit ${props.sha.slice(0, 7)} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h) => {
      const { owner, name, sha } = h.props;
      const here = AppRoute.Commit.href({ params: h.props });
      const commitHref = (hash: string) =>
        AppRoute.Commit.href({ params: { owner, name, sha: hash } });
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        AsyncResult.match(h.queries.commit, {
          onInitial: () => loading(h, "commit"),
          onFailure: (result) => failed(h, result, "commit", here),
          onSuccess: ({
            value: {
              commit,
              files,
              truncated,
              parentMissing,
              ci,
              verification,
            },
          }) => {
            const [subject = "", ...rest] = commit.message.split("\n");
            const body = rest.join("\n").trim();
            return h.article(
              h.h2(subject.trim() || "(no message)"),
              body === "" ? null : h.pre.class("text").children(body),
              h.p
                .class("muted")
                .children(
                  `${commit.author.name} authored `,
                  h.time
                    .attr("datetime", isoTime(commit.authoredAt))
                    .children(`${isoTime(commit.authoredAt).slice(0, 10)} UTC`),
                  commit.committer.name === commit.author.name
                    ? ""
                    : ` · ${commit.committer.name} committed`,
                ),
              verification === undefined
                ? null
                : h.p
                    .class("signature")
                    .children(
                      verificationBadge(h, verification),
                      " ",
                      h.span
                        .class("muted")
                        .children(verificationText(verification)),
                    ),
              h.p.class("crumbs").children(
                h.code(commit.hash),
                commit.parents.length === 0
                  ? " · no parents"
                  : [
                      commit.parents.length === 1
                        ? " · parent "
                        : " · parents ",
                      ...commit.parents.flatMap((parent, i) => [
                        i === 0 ? "" : ", ",
                        h.a
                          .attr("href", commitHref(parent))
                          .children(h.code(parent.slice(0, 7))),
                      ]),
                    ],
                " · ",
                h.a
                  .attr(
                    "href",
                    AppRoute.Tree.href({
                      params: { owner, name },
                      search: { ref: commit.hash },
                    }),
                  )
                  .children("Browse files"),
              ),
              AsyncResult.match(h.queries.checks, {
                onInitial: () => null,
                onFailure: () => null,
                onSuccess: ({ value }) =>
                  checkList(
                    h,
                    owner,
                    name,
                    sha,
                    value.checks,
                    [],
                    ci?.id ?? null,
                  ),
              }),
              commit.parents.length > 1
                ? h.p
                    .class("muted")
                    .children("A merge: the changes against its first parent.")
                : null,
              parentMissing === true
                ? h.p
                    .class("muted")
                    .children(
                      "Its parent is not stored here, so every file is shown as added.",
                    )
                : null,
              files.length === 0
                ? h.p.class("muted").children("No files changed.")
                : h.ol
                    .class("files diffs")
                    .children(
                      files.map((file, i) =>
                        plainDiffFile(h, { owner, name }, file, i),
                      ),
                    ),
              truncated
                ? h.p
                    .class("muted")
                    .children("More files changed than are listed here.")
                : null,
            );
          },
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      GetRepo.layer,
      GetCommit.layer,
      CommitChecksQuery.layer,
    ]),
  );
