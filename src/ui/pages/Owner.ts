// An owner's repositories: those this viewer may see.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetOrg, OwnerRepos } from "../api";
import { AppRoute } from "../routes";
import { failed, loading } from "../views";

export const OwnerPage = Html.component({
  name: "OwnerPage",
  props: Schema.Struct({ owner: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repos: { query: OwnerRepos, args: ({ props }) => ({ owner: props.owner }) },
    // A 404 here only means the owner is a user.
    org: { query: GetOrg, args: ({ props }) => ({ org: props.owner }) },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(props.owner)],
    view: (h) =>
      h.section(
        h.h1(
          h.props.owner,
          AsyncResult.isSuccess(h.queries.org)
            ? [" ", h.span.class("badge").children("organization")]
            : null,
        ),
        AsyncResult.isSuccess(h.queries.org) &&
          h.queries.org.value.yourRole !== null
          ? h.p(
              h.a
                .attr(
                  "href",
                  AppRoute.OrgMembers.href({
                    params: { org: h.props.owner },
                    search: {},
                  }),
                )
                .children("Members"),
              h.span
                .class("muted")
                .children(
                  ` · you are ${h.queries.org.value.yourRole === "admin" ? "an admin" : "a member"}`,
                ),
            )
          : null,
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
              ? h.p.class("muted").children("No repositories yet.")
              : h.ul.class("list").children(
                  value.repos.map((repo) =>
                    h.li.key(repo.name).children(
                      h.a
                        .attr(
                          "href",
                          AppRoute.Repo.href({
                            params: { owner: repo.owner, name: repo.name },
                          }),
                        )
                        .children(h.strong(repo.name)),
                      " ",
                      h.span.class("badge").children(repo.visibility),
                      (repo.state ?? "active") === "active"
                        ? null
                        : [
                            " ",
                            h.span
                              .class("badge")
                              .children(
                                repo.state === "importing"
                                  ? "importing"
                                  : "import failed",
                              ),
                          ],
                      repo.description === ""
                        ? null
                        : h.p.class("muted").children(repo.description),
                    ),
                  ),
                ),
        }),
      ),
  })
  .pipe(Component.provide([OwnerRepos.layer, GetOrg.layer]));
