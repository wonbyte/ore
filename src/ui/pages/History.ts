// A repository's history and its branches and tags. History is
// first-parent from a ref, newest first; Older pages on from the last
// listed commit's first parent, so it needs no cursor from the API.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetHistory,
  GetRepo,
  ListBranches,
  ListTags,
  RepoBranchRules,
} from "../api";
import { type BranchRules, refusedCommands, type Role } from "../../git/policy";
import { AppRoute } from "../routes";
import {
  administers,
  commitList,
  failed,
  formError,
  loading,
  repoHeader,
  writeForm,
} from "../views";

const DONE: Record<string, string> = {
  created: "Branch created.",
  deleted: "Branch deleted.",
  "tag-created": "Tag created.",
  "tag-deleted": "Tag deleted.",
};

const PAGE = 30;

export const CommitsPage = Html.component({
  name: "CommitsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    ref: Schema.optional(Schema.String),
    from: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    // One more than a page, to tell whether there is an older one; a
    // path's history says where to go on itself.
    history: {
      query: GetHistory,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        ref: props.ref,
        path: props.path,
        limit: props.path === undefined ? PAGE + 1 : PAGE,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(
        `Commits${(props.from ?? props.ref) === undefined ? "" : ` · ${props.from ?? props.ref}`} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h) => {
      const { owner, name, ref, from, path } = h.props;
      const here = AppRoute.Commits.href({
        params: { owner, name },
        search: { ref, from, path },
      });
      return h.section(
        repoHeader(h, owner, name, "code", administers(h.queries.repo)),
        AsyncResult.match(h.queries.history, {
          onInitial: () => loading(h, "history"),
          onFailure: (result) => failed(h, result, "history", here),
          onSuccess: ({ value }) => {
            const shown = value.commits.slice(0, PAGE);
            const older =
              path !== undefined
                ? (value.next ?? undefined)
                : value.commits.length > PAGE
                  ? shown[shown.length - 1]?.parents[0]
                  : undefined;
            return [
              h.p
                .class("crumbs")
                .children(
                  "History of ",
                  ...(path === undefined ? [] : [h.code(path), " on "]),
                  h.span.class("badge").children(from ?? value.ref),
                  from === undefined
                    ? null
                    : [" from ", h.code(value.ref.slice(0, 7))],
                  " · ",
                  h.a
                    .attr(
                      "href",
                      AppRoute.Branches.href({ params: { owner, name } }),
                    )
                    .children("Branches and tags"),
                ),
              shown.length === 0
                ? h.p
                    .class("muted")
                    .children(
                      path === undefined
                        ? "No commits."
                        : older === undefined
                          ? "No commits changed it."
                          : "None in this range; older pages may have some.",
                    )
                : commitList(h, owner, name, shown),
              h.nav
                .class("pager")
                .attr("aria-label", "Pages")
                .children(
                  from !== undefined
                    ? h.a
                        .attr(
                          "href",
                          AppRoute.Commits.href({
                            params: { owner, name },
                            search: { ref: from, path },
                          }),
                        )
                        .children("Newest")
                    : ref === undefined
                      ? null
                      : h.a
                          .attr(
                            "href",
                            AppRoute.Commits.href({
                              params: { owner, name },
                              search: { path },
                            }),
                          )
                          .children("Default branch"),
                  older === undefined
                    ? null
                    : h.a
                        .attr(
                          "href",
                          AppRoute.Commits.href({
                            params: { owner, name },
                            search: {
                              ref: older,
                              from: from ?? value.ref,
                              path,
                            },
                          }),
                        )
                        .children("Older"),
                ),
            ];
          },
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetHistory.layer]));

export const BranchesPage = Html.component({
  name: "BranchesPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    branches: {
      query: ListBranches,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    tags: {
      query: ListTags,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    // The rules, so a Delete the push policy would refuse is not offered.
    rules: {
      query: RepoBranchRules,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Branches · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.Branches.href({
        params: { owner, name },
        search: {},
      });
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      // As the API: writers, with a session that writes.
      const csrf =
        session !== null &&
        session.scope !== "read" &&
        (role === "write" || role === "admin")
          ? session.csrf
          : null;
      // Whether the push policy (src/git/policy.ts), as the API applies
      // it, lets this viewer delete a ref; rules not yet known offer it.
      const mayDelete = (ref: string): boolean =>
        role === undefined ||
        !AsyncResult.isSuccess(h.queries.rules) ||
        !AsyncResult.isSuccess(h.queries.repo) ||
        !refusedCommands([{ ref, oldOid: "", newOid: "", kind: "delete" }], {
          role: role as Role,
          defaultBranch: h.queries.repo.value.defaultBranch,
          // The API's own rules, already validated when they were set.
          rules: h.queries.rules.value as unknown as BranchRules,
        }).has(ref);
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      // A tag links by the object it names: a branch of the same name
      // would win a lookup by name.
      const tree = (ref: string) =>
        AppRoute.Tree.href({ params: { owner, name }, search: { ref } });
      const history = (ref: string) =>
        AppRoute.Commits.href({ params: { owner, name }, search: { ref } });
      return h.section(
        repoHeader(h, owner, name, "code", administers(h.queries.repo)),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        h.h2("Branches"),
        AsyncResult.match(h.queries.branches, {
          onInitial: () => loading(h, "branches"),
          onFailure: (result) => failed(h, result, "branches", here),
          onSuccess: ({ value }) =>
            value.branches.length === 0
              ? h.p.class("muted").children("No branches yet.")
              : h.ul.class("list").children(
                  ...value.branches.map((branch) =>
                    h.li.key(branch.name).children(
                      h.a.attr("href", tree(branch.name)).children(branch.name),
                      branch.default
                        ? [" ", h.span.class("badge").children("default")]
                        : null,
                      branch.ci === undefined
                        ? null
                        : [
                            " ",
                            h.span
                              .class("badge", `ci-${branch.ci.status}`)
                              .attr("title", "The tip's latest CI run")
                              .children(`CI ${branch.ci.status}`),
                          ],
                      h.p.class("muted").children(
                        h.code(branch.oid.slice(0, 7)),
                        " · ",
                        h.a
                          .attr("href", history(branch.name))
                          .children("History"),
                        branch.default
                          ? null
                          : [
                              " · ",
                              h.a
                                .attr(
                                  "href",
                                  AppRoute.Compare.href({
                                    params: { owner, name },
                                    search: { head: branch.name },
                                  }),
                                )
                                .children("Compare"),
                            ],
                      ),
                      csrf === null ||
                        branch.default ||
                        !mayDelete(`refs/heads/${branch.name}`)
                        ? null
                        : writeForm(
                            h,
                            `${base}/branches/delete`,
                            csrf,
                            h.input.attrs({
                              type: "hidden",
                              name: "name",
                              value: branch.name,
                            }),
                            h.button
                              .attrs({
                                type: "submit",
                                "aria-label": `Delete ${branch.name}`,
                              })
                              .children("Delete"),
                          ),
                    ),
                  ),
                ),
        }),
        csrf === null
          ? null
          : writeForm(
              h,
              `${base}/branches`,
              csrf,
              h.label.attr("for", "branch-name").children("New branch"),
              h.input.attrs({
                id: "branch-name",
                name: "name",
                required: "",
                maxlength: "255",
                autocomplete: "off",
              }),
              h.label
                .attr("for", "branch-target")
                .children("From (a branch, tag or commit id)"),
              h.input.attrs({
                id: "branch-target",
                name: "target",
                required: "",
                value: AsyncResult.isSuccess(h.queries.repo)
                  ? h.queries.repo.value.defaultBranch
                  : "",
              }),
              h.button
                .class("primary")
                .attr("type", "submit")
                .children("Create branch"),
            ),
        h.h2("Tags"),
        AsyncResult.match(h.queries.tags, {
          onInitial: () => loading(h, "tags"),
          onFailure: (result) => failed(h, result, "tags", here),
          onSuccess: ({ value }) =>
            value.tags.length === 0
              ? h.p.class("muted").children("No tags.")
              : h.ul.class("list").children(
                  ...value.tags.map((tag) =>
                    h.li.key(tag.name).children(
                      h.a.attr("href", tree(tag.target)).children(tag.name),
                      tag.annotated
                        ? [" ", h.span.class("badge").children("annotated")]
                        : null,
                      h.p
                        .class("muted")
                        .children(
                          h.code(tag.target.slice(0, 7)),
                          " · ",
                          h.a
                            .attr("href", history(tag.target))
                            .children("History"),
                        ),
                      csrf === null || !mayDelete(`refs/tags/${tag.name}`)
                        ? null
                        : writeForm(
                            h,
                            `${base}/tags/delete`,
                            csrf,
                            h.input.attrs({
                              type: "hidden",
                              name: "name",
                              value: tag.name,
                            }),
                            h.button
                              .attrs({
                                type: "submit",
                                "aria-label": `Delete tag ${tag.name}`,
                              })
                              .children("Delete"),
                          ),
                    ),
                  ),
                ),
        }),
        csrf === null
          ? null
          : writeForm(
              h,
              `${base}/tags`,
              csrf,
              h.label.attr("for", "tag-name").children("New tag"),
              h.input.attrs({
                id: "tag-name",
                name: "name",
                required: "",
                maxlength: "255",
                autocomplete: "off",
              }),
              h.label
                .attr("for", "tag-target")
                .children("At (a branch, tag or commit id)"),
              h.input.attrs({
                id: "tag-target",
                name: "target",
                required: "",
                value: AsyncResult.isSuccess(h.queries.repo)
                  ? h.queries.repo.value.defaultBranch
                  : "",
              }),
              h.button
                .class("primary")
                .attr("type", "submit")
                .children("Create tag"),
            ),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      ListBranches.layer,
      ListTags.layer,
      RepoBranchRules.layer,
    ]),
  );
