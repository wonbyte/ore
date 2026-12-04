// Stars: who starred a repository (/:owner/:name/stargazers), and the
// signed-in viewer's own starred repositories (/settings/stars). Starring
// itself is a form on the repository's page (POST /:owner/:name/star).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetRepo, GetStargazers, ListStarred } from "../api";
import { AppRoute } from "../routes";
import { administers, failed, loading, pager, repoHeader } from "../views";

export const StargazersPage = Html.component({
  name: "StargazersPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    before: Schema.optional(Schema.Number),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    gazers: {
      query: GetStargazers,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        before: props.before,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Stargazers · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, before } = h.props;
      const href = (at: number | undefined) =>
        AppRoute.Stargazers.href({
          params: { owner, name },
          search: { before: at },
        });
      return h.section(
        repoHeader(h, owner, name, "code", administers(h.queries.repo)),
        AsyncResult.match(h.queries.gazers, {
          onInitial: () => loading(h, "stargazers"),
          onFailure: (result) => failed(h, result, "repository", href(before)),
          onSuccess: ({ value }) =>
            h.div(
              h.h2(
                value.count === 1 ? "1 stargazer" : `${value.count} stargazers`,
              ),
              value.count === 0
                ? h.p.class("muted").children("No one has starred it yet.")
                : h.ul.class("list").children(
                    value.stargazers.map((login) =>
                      h.li.key(login).children(
                        h.a
                          .attr(
                            "href",
                            AppRoute.Owner.href({
                              params: { owner: login },
                            }),
                          )
                          .children(login),
                      ),
                    ),
                  ),
              pager(h, before, value.next, href),
            ),
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetStargazers.layer]));

export const StarsPage = Html.component({
  name: "StarsPage",
  props: Schema.Struct({ before: Schema.optional(Schema.Number) }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    starred: {
      query: ListStarred,
      args: ({ props }) => ({ before: props.before }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Your stars")],
    view: (h) => {
      const href = (before: number | undefined) =>
        AppRoute.Stars.href({ search: { before } });
      return h.section(
        h.h1("Your stars"),
        AsyncResult.match(h.queries.starred, {
          onInitial: () => loading(h, "your stars"),
          onFailure: (result) =>
            failed(h, result, "stars", href(h.props.before)),
          onSuccess: ({ value }) => [
            value.repos.length === 0
              ? h.p
                  .class("muted")
                  .children(
                    h.props.before === undefined && value.next === null
                      ? "You have not starred any repositories. Star one from its page."
                      : "None you can see in this range.",
                  )
              : h.ul.class("list").children(
                  value.repos.map((repo) =>
                    h.li.key(repo.fullName).children(
                      h.a
                        .attr(
                          "href",
                          AppRoute.Repo.href({
                            params: { owner: repo.owner, name: repo.name },
                          }),
                        )
                        .children(h.strong(repo.fullName)),
                      " ",
                      h.span.class("badge").children(repo.visibility),
                      repo.description === ""
                        ? null
                        : h.p.class("muted").children(repo.description),
                    ),
                  ),
                ),
            pager(h, h.props.before, value.next, href),
          ],
        }),
      );
    },
  })
  .pipe(Component.provide([ListStarred.layer]));
