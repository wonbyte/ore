// Compare two refs: what the head adds since it forked from the base, as
// a pull request between them would show it (its commits, oldest first,
// and a "three-dot" diff). Two branches can become a pull request from
// here (writers).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetComparison, GetRepo, RepoTemplates } from "../api";
import { AppRoute } from "../routes";
import {
  commitList,
  failed,
  formError,
  loading,
  repoHeader,
  startText,
  templateKey,
  templateOf,
  writeForm,
  writes,
  draftCheckbox,
} from "../views";
import { plainDiffFile } from "./PullChanges";

// The longest title the API takes (MAX_PULL_TITLE in src/catalog/model.ts).
const MAX_PULL_TITLE = 256;

function branchOf(ref: string | null): string | null {
  return ref?.startsWith("refs/heads/") === true
    ? ref.slice("refs/heads/".length)
    : null;
}

export const ComparePage = Html.component({
  name: "ComparePage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    base: Schema.optional(Schema.String),
    head: Schema.optional(Schema.String),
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
    templates: {
      query: RepoTemplates,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    // Only once both sides are named.
    comparison: {
      query: GetComparison,
      args: ({ props, queries }) => {
        const base =
          props.base ??
          (AsyncResult.isSuccess(queries.repo)
            ? queries.repo.value.defaultBranch
            : undefined);
        return base === undefined || props.head === undefined
          ? undefined
          : { owner: props.owner, name: props.name, base, head: props.head };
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
        props.head === undefined
          ? `Compare · ${props.owner}/${props.name}`
          : `${props.head} vs ${props.base ?? "the default branch"} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h) => {
      const { owner, name, head } = h.props;
      const repo = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value
        : null;
      const base = h.props.base ?? repo?.defaultBranch;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const here = AppRoute.Compare.href({
        params: { owner, name },
        search: { base: h.props.base, head },
      });
      // Without a base the comparison waits on the repository's default
      // branch: a repository that fails to load is the page's answer.
      const repoFailure = AsyncResult.isFailure(h.queries.repo)
        ? h.queries.repo
        : null;
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.h2("Compare"),
        formError(h, h.props.error),
        // A plain GET form: it works before the script loads.
        h.form
          .attrs({
            method: "get",
            action: AppRoute.Compare.href({
              params: { owner, name },
              search: {},
            }),
          })
          .class("filter-form")
          .children(
            h.div(
              h.label.attr("for", "compare-base").children("Base"),
              h.input.attrs({
                id: "compare-base",
                name: "base",
                value: base ?? "",
                placeholder: "branch, tag or full commit id",
              }),
            ),
            h.div(
              h.label.attr("for", "compare-head").children("Head"),
              h.input.attrs({
                id: "compare-head",
                name: "head",
                value: head ?? "",
                required: "",
                placeholder: "branch, tag or full commit id",
              }),
            ),
            h.button.attr("type", "submit").children("Compare"),
          ),
        repoFailure !== null
          ? failed(h, repoFailure, "repository", here)
          : head === undefined
            ? h.p
                .class("muted")
                .children(
                  "Name a head to see what it adds since it forked from the base (the default branch unless named).",
                )
            : AsyncResult.match(h.queries.comparison, {
                onInitial: () => loading(h, "comparison"),
                onFailure: (result) => failed(h, result, "comparison", here),
                onSuccess: ({ value }) => {
                  const headBranch = branchOf(value.headRef);
                  const baseBranch = branchOf(value.baseRef);
                  const open =
                    session !== null &&
                    writes(session, repo?.yourRole) &&
                    headBranch !== null &&
                    baseBranch !== null &&
                    headBranch !== baseBranch &&
                    value.aheadBy > 0
                      ? h.details.class("new").children(
                          h.summary("Open a pull request"),
                          writeForm(
                            h,
                            `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
                            session.csrf,
                            h.input.attrs({
                              type: "hidden",
                              name: "from",
                              value: "compare",
                            }),
                            h.input.attrs({
                              type: "hidden",
                              name: "head",
                              value: headBranch,
                            }),
                            h.input.attrs({
                              type: "hidden",
                              name: "base",
                              value: baseBranch,
                            }),
                            h.label
                              .attr("for", "compare-title")
                              .children("Title"),
                            h.input.attrs({
                              id: "compare-title",
                              name: "title",
                              required: "",
                              maxlength: String(MAX_PULL_TITLE),
                              // A single commit's subject is a fair start.
                              value:
                                value.commits.length === 1
                                  ? (value.commits[0]?.message
                                      .split("\n")[0]
                                      ?.trim() ?? "")
                                  : "",
                            }),
                            h.label
                              .attr("for", "compare-body")
                              .children("Description (Markdown)"),
                            h.textarea
                              .attrs({
                                id: "compare-body",
                                name: "body",
                                rows: "6",
                              })
                              .key(templateKey(h.queries.templates))
                              .onMount(
                                startText(
                                  templateOf(h.queries.templates, "pull"),
                                ),
                              ),
                            draftCheckbox(h),
                            h.button
                              .class("primary")
                              .attr("type", "submit")
                              .children("Open pull request"),
                          ),
                        )
                      : null;
                  return h.div(
                    h.p
                      .class("muted")
                      .children(
                        h.code(value.headSha.slice(0, 7)),
                        ` is ${value.aheadBy} commit(s) ahead of and ${value.behindBy} behind `,
                        h.code(value.baseSha.slice(0, 7)),
                        value.mergeBase === null
                          ? "; they share no history, so every file shows as added."
                          : ".",
                      ),
                    open,
                    h.h3("Commits"),
                    value.commits.length === 0
                      ? h.p
                          .class("muted")
                          .children("The head adds no commits to the base.")
                      : commitList(h, owner, name, value.commits),
                    value.commitsTruncated
                      ? h.p
                          .class("muted")
                          .children(
                            `Only the first ${value.commits.length} commits are listed.`,
                          )
                      : null,
                    h.h3("Files changed"),
                    value.files.length === 0
                      ? h.p.class("muted").children("No files changed.")
                      : h.ol
                          .class("files diffs")
                          .children(
                            value.files.map((file, i) =>
                              plainDiffFile(h, file, i),
                            ),
                          ),
                    value.truncated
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
      CurrentSession.layer,
      GetRepo.layer,
      RepoTemplates.layer,
      GetComparison.layer,
    ]),
  );
