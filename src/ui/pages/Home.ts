// The front page: the signed-in user's repositories, with a form to
// create one, or a pointer to sign in.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, CurrentUser } from "../api";
import { AppRoute } from "../routes";
import { failed, formError, loading, writeForm } from "../views";
import { OwnerPage } from "./Owner";

// Importing a public https git repository: the API copies it, and the
// repository's page shows the import until it is done.
function importRepo<Msg>(h: Html.H<Msg>, csrf: string, login: string) {
  return h.details.class("new").children(
    h.summary("Import repository"),
    writeForm(
      h,
      "/new/import",
      csrf,
      h.label
        .attr("for", "import-url")
        .children("Source (a public https git URL)"),
      h.input.attrs({
        id: "import-url",
        name: "url",
        type: "url",
        required: "",
        placeholder: "https://github.com/owner/name.git",
        autocomplete: "off",
      }),
      h.label
        .attr("for", "import-branch")
        .children("Branch (optional: the source's default branch)"),
      h.input.attrs({
        id: "import-branch",
        name: "branch",
        autocomplete: "off",
      }),
      h.label
        .attr("for", "import-owner")
        .children("Owner (optional: an organization you belong to)"),
      h.input.attrs({
        id: "import-owner",
        name: "owner",
        placeholder: login,
        autocomplete: "off",
        pattern: "\\s*[A-Za-z0-9][A-Za-z0-9._\\-]*\\s*",
      }),
      h.label.attr("for", "import-name").children("Name"),
      h.input.attrs({
        id: "import-name",
        name: "name",
        required: "",
        maxlength: "63",
        pattern: "\\s*[A-Za-z0-9][A-Za-z0-9._\\-]*\\s*",
      }),
      h.label
        .attr("for", "import-description")
        .children("Description (optional)"),
      h.input.attrs({ id: "import-description", name: "description" }),
      h.select
        .attrs({ name: "visibility", "aria-label": "Visibility" })
        .children(
          h.option.attr("value", "private").children("Private"),
          h.option.attr("value", "public").children("Public"),
        ),
      h.button
        .class("primary")
        .attr("type", "submit")
        .children("Import repository"),
    ),
  );
}

export const HomePage = Html.component({
  name: "HomePage",
  props: Schema.Struct({
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    me: { query: CurrentUser, args: () => ({}) },
    session: { query: CurrentSession, args: () => ({}) },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Home")],
    view: (h) => {
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      // Only an admin-scoped session creates repositories, as in the API.
      const newRepo =
        session === null
          ? null
          : session.scope !== "admin"
            ? h.p
                .class("muted")
                .children(
                  "Creating repositories needs a session started with an admin-scoped token.",
                )
            : h.div(
                h.details.class("new").children(
                  h.summary("New repository"),
                  writeForm(
                    h,
                    "/new",
                    session.csrf,
                    h.label.attr("for", "repo-name").children("Name"),
                    h.input.attrs({
                      id: "repo-name",
                      name: "name",
                      required: "",
                      maxlength: "63",
                      pattern: "[A-Za-z0-9][A-Za-z0-9._\\-]*",
                    }),
                    h.label
                      .attr("for", "repo-owner")
                      .children(
                        "Owner (optional: an organization you belong to)",
                      ),
                    h.input.attrs({
                      id: "repo-owner",
                      name: "owner",
                      placeholder: session.login,
                      autocomplete: "off",
                      pattern: "\\s*[A-Za-z0-9][A-Za-z0-9._\\-]*\\s*",
                    }),
                    h.label
                      .attr("for", "repo-description")
                      .children("Description (optional)"),
                    h.input.attrs({
                      id: "repo-description",
                      name: "description",
                    }),
                    h.select
                      .attrs({ name: "visibility", "aria-label": "Visibility" })
                      .children(
                        h.option.attr("value", "private").children("Private"),
                        h.option.attr("value", "public").children("Public"),
                      ),
                    h.button
                      .class("primary")
                      .attr("type", "submit")
                      .children("Create repository"),
                  ),
                ),
                importRepo(h, session.csrf, session.login),
              );
      return AsyncResult.match(h.queries.me, {
        onInitial: () => loading(h, "your account"),
        onFailure: (result) =>
          failed(h, result, "account", AppRoute.Home.href()),
        onSuccess: ({ value }) =>
          value === null
            ? h.section(
                h.h1("ore"),
                h.p("A git host that runs on Cloudflare."),
                h.p(
                  h.a
                    .attr("href", AppRoute.Login.href({ search: {} }))
                    .children("Sign in"),
                  " with a personal access token to see your repositories.",
                ),
              )
            : h.div(
                formError(h, h.props.error),
                h.p.children(
                  h.a
                    .attr("href", AppRoute.Stars.href({ search: {} }))
                    .children("Your stars"),
                  " · ",
                  h.a
                    .attr("href", AppRoute.Notifications.href({}))
                    .children("Notifications"),
                ),
                h.props.done === "repo-deleted"
                  ? h.p.attr("role", "status").children("Repository deleted.")
                  : null,
                newRepo,
                OwnerPage(h, {
                  key: value.user.login,
                  props: { owner: value.user.login },
                }),
              ),
      });
    },
  })
  .pipe(Component.provide([CurrentUser.layer, CurrentSession.layer]));
