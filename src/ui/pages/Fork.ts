// Forking a repository: a copy under the viewer, or an organization they
// administer, made by Artifacts (POST /:owner/:name/fork). As for creating
// a repository, only an admin-scoped session may; the API decides the
// rest (a private repository's fork stays private).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetRepo } from "../api";
import { AppRoute } from "../routes";
import {
  administers,
  failed,
  formError,
  loading,
  repoHeader,
  writeForm,
} from "../views";

export const ForkPage = Html.component({
  name: "ForkPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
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
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Fork · ${props.owner}/${props.name}`)],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.RepoFork.href({
        params: { owner, name },
        search: {},
      });
      const page = AsyncResult.all({
        session: h.queries.session,
        repo: h.queries.repo,
      });
      return h.section(
        repoHeader(h, owner, name, "code", administers(h.queries.repo)),
        h.h2("Fork this repository"),
        formError(h, h.props.error),
        AsyncResult.match(page, {
          onInitial: () => loading(h, "repository"),
          onFailure: (result) => failed(h, result, "repository", here),
          onSuccess: ({ value: { session, repo } }) => {
            if (session === null)
              return h.p(
                h.a
                  .attr("href", AppRoute.Login.href({ search: {} }))
                  .children("Sign in"),
                " to fork this repository.",
              );
            if (session.scope !== "admin")
              return h.p
                .class("muted")
                .children(
                  "Forking needs a session started with an admin-scoped token.",
                );
            if ((repo.state ?? "active") !== "active")
              return h.p
                .class("muted")
                .children("Only a repository that is ready can be forked.");
            const isPrivate = repo.visibility !== "public";
            return writeForm(
              h,
              `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/fork`,
              session.csrf,
              h.p(
                "A copy of ",
                h.code(`${owner}/${name}`),
                " that you can push to. It records where it came from.",
              ),
              h.label
                .attr("for", "fork-owner")
                .children("Owner (optional: an organization you administer)"),
              h.input.attrs({
                id: "fork-owner",
                name: "owner",
                placeholder: session.login,
                autocomplete: "off",
                pattern: "\\s*[A-Za-z0-9][A-Za-z0-9._\\-]*\\s*",
              }),
              h.label.attr("for", "fork-name").children("Name"),
              h.input.attrs({
                id: "fork-name",
                name: "name",
                value: name,
                required: "",
                maxlength: "63",
                pattern: "\\s*[A-Za-z0-9][A-Za-z0-9._\\-]*\\s*",
              }),
              h.label
                .attr("for", "fork-description")
                .children("Description (optional)"),
              h.input.attrs({
                id: "fork-description",
                name: "description",
                value: repo.description,
              }),
              isPrivate
                ? h.input.attrs({
                    type: "hidden",
                    name: "visibility",
                    value: "private",
                  })
                : h.select
                    .attrs({ name: "visibility", "aria-label": "Visibility" })
                    .children(
                      h.option.attr("value", "public").children("Public"),
                      h.option.attr("value", "private").children("Private"),
                    ),
              ...(isPrivate
                ? [
                    h.p
                      .class("muted")
                      .children("The fork of a private repository is private."),
                  ]
                : []),
              h.label.children(
                h.input.attrs({
                  type: "checkbox",
                  name: "defaultBranchOnly",
                  value: "1",
                }),
                ` Copy only the ${repo.defaultBranch} branch`,
              ),
              h.button.attr("type", "submit").children("Fork repository"),
            );
          },
        }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, GetRepo.layer]));
