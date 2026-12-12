// An owner's page: a user's contribution graph, and the repositories this
// viewer may see.

import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetContributions, GetOrg, OwnerRepos } from "../api";
import { contributionGraph } from "../contributions";
import { AppRoute } from "../routes";
import { avatar, failed, loading, topicChips } from "../views";

export const OwnerPage = Html.component({
  name: "OwnerPage",
  props: Schema.Struct({
    owner: Schema.String,
    // On the front page: the repositories alone, under its own greeting.
    embedded: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repos: { query: OwnerRepos, args: ({ props }) => ({ owner: props.owner }) },
    // A 404 here only means the owner is a user. The front page shows
    // the signed-in user's own repositories, and never asks.
    org: {
      query: GetOrg,
      args: ({ props }) =>
        props.embedded === true ? undefined : { org: props.owner },
    },
    // A 404 here means the owner is no user (an organisation).
    contributions: {
      query: GetContributions,
      args: ({ props }) =>
        props.embedded === true ? undefined : { login: props.owner },
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(props.owner)],
    view: (h) => {
      const org = AsyncResult.isSuccess(h.queries.org)
        ? h.queries.org.value
        : null;
      const repos = AsyncResult.isSuccess(h.queries.repos)
        ? h.queries.repos.value.repos
        : null;
      const agentOf = AsyncResult.isSuccess(h.queries.contributions)
        ? (h.queries.contributions.value.agentOf ?? null)
        : null;
      // Only a 404 means a user: loading or another failure names neither.
      const kind =
        org !== null
          ? "Organization"
          : AsyncResult.isFailure(h.queries.org) &&
              Option.getOrUndefined(AsyncResult.error(h.queries.org))
                ?.status === 404
            ? "User"
            : null;
      return h.div
        .class(h.props.embedded === true ? "profile embedded" : "profile")
        .children(
          h.props.embedded === true
            ? null
            : h.aside.class("profile-card").children(
                avatar(h, h.props.owner, "huge"),
                h.h1.class("profile-name").children(h.props.owner),
                kind === null ? null : h.p.class("muted").children(kind),
                // An agent says whom it works for, and links its page of
                // quotas and activity (its owner's to read).
                agentOf === null
                  ? null
                  : h.p(
                      h.span.class("muted").children("Agent of "),
                      h.a
                        .attr(
                          "href",
                          AppRoute.Owner.href({ params: { owner: agentOf } }),
                        )
                        .children(agentOf),
                      " · ",
                      h.a
                        .attr(
                          "href",
                          AppRoute.Agent.href({
                            params: { login: h.props.owner },
                            search: {},
                          }),
                        )
                        .children("Activity and quotas"),
                    ),
                repos === null
                  ? null
                  : h.p
                      .class("profile-stat")
                      .children(
                        h.strong(String(repos.length)),
                        repos.length === 1 ? " repository" : " repositories",
                      ),
                org !== null && org.yourRole !== null
                  ? h.p(
                      h.a
                        .class("button")
                        .attr(
                          "href",
                          AppRoute.OrgMembers.href({
                            params: { org: h.props.owner },
                            search: {},
                          }),
                        )
                        .children("Members"),
                      h.span
                        .class("muted small")
                        .children(
                          ` You are ${org.yourRole === "admin" ? "an admin" : "a member"}.`,
                        ),
                    )
                  : null,
              ),
          h.div.class("profile-main").children(
            kind === "User" &&
              AsyncResult.isSuccess(h.queries.contributions) &&
              h.queries.contributions.value.complete
              ? contributionGraph(h, h.queries.contributions.value)
              : null,
            h.section.class("profile-repos").children(
              h.h2(
                h.props.embedded === true
                  ? "Your repositories"
                  : "Repositories",
              ),
              AsyncResult.match(h.queries.repos, {
                onInitial: () => loading(h, "repositories"),
                onFailure: (result) =>
                  failed(
                    h,
                    result,
                    "owner",
                    AppRoute.Owner.href({ params: { owner: h.props.owner } }),
                  ),
                onSuccess: ({ value }) =>
                  value.repos.length === 0
                    ? h.div
                        .class("blankslate")
                        .children(
                          h.p.children(h.strong("No repositories yet.")),
                          h.p
                            .class("muted")
                            .children(
                              h.props.embedded === true
                                ? "Create your first repository above."
                                : "Nothing to show here yet.",
                            ),
                        )
                    : h.ul.class("list repo-list").children(
                        value.repos.map((repo) =>
                          h.li.key(repo.name).children(
                            h.div.class("repo-row-head").children(
                              h.a
                                .class("repo-name")
                                .attr(
                                  "href",
                                  AppRoute.Repo.href({
                                    params: {
                                      owner: repo.owner,
                                      name: repo.name,
                                    },
                                  }),
                                )
                                .children(repo.name),
                              h.span.class("badge").children(repo.visibility),
                              repo.archived === undefined
                                ? null
                                : h.span
                                    .class("badge warn")
                                    .children("archived"),
                              (repo.state ?? "active") === "active"
                                ? null
                                : h.span
                                    .class("badge")
                                    .children(
                                      repo.state === "importing"
                                        ? "importing"
                                        : "import failed",
                                    ),
                            ),
                            repo.forkedFrom === undefined
                              ? null
                              : h.p
                                  .class("muted small")
                                  .children(`Forked from ${repo.forkedFrom}`),
                            repo.description === ""
                              ? null
                              : h.p.class("muted").children(repo.description),
                            topicChips(h, repo.topics ?? []),
                          ),
                        ),
                      ),
              }),
            ),
          ),
        );
    },
  })
  .pipe(
    Component.provide([OwnerRepos.layer, GetOrg.layer, GetContributions.layer]),
  );
