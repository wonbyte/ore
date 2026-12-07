// Forking a repository: a copy under the viewer, or an organization they
// administer, made by Artifacts (POST /:owner/:name/fork). As for creating
// a repository, only an admin-scoped session may; the API decides the
// rest (a private repository's fork stays private).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetForks, GetRepo } from "../api";
import { AppRoute } from "../routes";
import {
  date,
  failed,
  formError,
  loading,
  pager,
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
        repoHeader(h, owner, name, "code", h.queries.repo),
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
              h.button
                .class("primary")
                .attr("type", "submit")
                .children("Fork repository"),
            );
          },
        }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, GetRepo.layer]));

// A new repository from a template (POST /:owner/:name/generate): its
// default branch's files in one first commit, under the viewer or an
// organization they administer. Only an admin-scoped session may.
export const GeneratePage = Html.component({
  name: "GeneratePage",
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
    head: ({ props }) => [
      Head.title(`Use this template · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.RepoGenerate.href({
        params: { owner, name },
        search: {},
      });
      const page = AsyncResult.all({
        session: h.queries.session,
        repo: h.queries.repo,
      });
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.h2("Create a repository from this template"),
        formError(h, h.props.error),
        AsyncResult.match(page, {
          onInitial: () => loading(h, "repository"),
          onFailure: (result) => failed(h, result, "repository", here),
          onSuccess: ({ value: { session, repo } }) => {
            if (repo.template !== true)
              return h.p
                .class("muted")
                .children("This repository is not a template.");
            if (session === null)
              return h.p(
                h.a
                  .attr("href", AppRoute.Login.href({ search: {} }))
                  .children("Sign in"),
                " to use this template.",
              );
            if (session.scope !== "admin")
              return h.p
                .class("muted")
                .children(
                  "Creating a repository needs a session started with an admin-scoped token.",
                );
            const isPrivate = repo.visibility !== "public";
            return writeForm(
              h,
              `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/generate`,
              session.csrf,
              h.p(
                "A new repository with the files of ",
                h.code(`${owner}/${name}`),
                ` on ${repo.defaultBranch}, in one first commit by you. Its history is not copied.`,
              ),
              h.label
                .attr("for", "generate-owner")
                .children("Owner (optional: an organization you administer)"),
              h.input.attrs({
                id: "generate-owner",
                name: "owner",
                placeholder: session.login,
                autocomplete: "off",
                pattern: "\\s*[A-Za-z0-9][A-Za-z0-9._\\-]*\\s*",
              }),
              h.label.attr("for", "generate-name").children("Name"),
              h.input.attrs({
                id: "generate-name",
                name: "name",
                required: "",
                maxlength: "63",
                autocomplete: "off",
                pattern: "\\s*[A-Za-z0-9][A-Za-z0-9._\\-]*\\s*",
              }),
              h.label
                .attr("for", "generate-description")
                .children("Description (optional)"),
              h.input.attrs({
                id: "generate-description",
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
                      h.option
                        .attrs({ value: "private", selected: "" })
                        .children("Private"),
                    ),
              ...(isPrivate
                ? [
                    h.p
                      .class("muted")
                      .children(
                        "A repository generated from a private template is private.",
                      ),
                  ]
                : []),
              h.button
                .class("primary")
                .attr("type", "submit")
                .children("Create repository"),
            );
          },
        }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, GetRepo.layer]));

// A repository's forks (/:owner/:name/forks), as they are named now; the
// ones the viewer cannot read are left out.
export const ForksPage = Html.component({
  name: "ForksPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    before: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    forks: {
      query: GetForks,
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
    head: ({ props }) => [Head.title(`Forks · ${props.owner}/${props.name}`)],
    view: (h) => {
      const { owner, name, before } = h.props;
      const href = (at: string | undefined) =>
        AppRoute.Forks.href({
          params: { owner, name },
          search: { before: at },
        });
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        AsyncResult.match(h.queries.forks, {
          onInitial: () => loading(h, "forks"),
          onFailure: (result) => failed(h, result, "repository", href(before)),
          onSuccess: ({ value }) =>
            h.div(
              h.h2("Forks"),
              value.forks.length === 0
                ? h.p.class("muted").children(
                    // Entries on this page may all be hidden while
                    // older pages hold forks the viewer can see.
                    value.next !== null
                      ? "None you can see on this page."
                      : before === undefined
                        ? "No forks you can see."
                        : "No more forks you can see.",
                  )
                : h.ul.class("list").children(
                    value.forks.map((fork) =>
                      h.li.key(fork.fullName).children(
                        h.a
                          .attr(
                            "href",
                            AppRoute.Repo.href({
                              params: { owner: fork.owner, name: fork.name },
                            }),
                          )
                          .children(fork.fullName),
                        " ",
                        h.span.class("badge").children(fork.visibility),
                        h.span
                          .class("muted")
                          .children(
                            " · forked ",
                            h.time
                              .attr("datetime", fork.forkedAt)
                              .children(date(fork.forkedAt)),
                          ),
                        ...(fork.description === ""
                          ? []
                          : [h.p.class("muted").children(fork.description)]),
                      ),
                    ),
                  ),
              pager(h, before, value.next, href),
            ),
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetForks.layer]));
