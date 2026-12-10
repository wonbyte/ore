// The front page: the signed-in user's repositories, with a form to
// create one, or a pointer to sign in.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, CurrentUser, ListFeatured } from "../api";
import type { ApiError, Featured } from "../domain";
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
      h.label.children(
        h.input.attrs({ type: "checkbox", name: "github", value: "1" }),
        " Also bring its issues and pull requests (a github.com repository)",
      ),
      h.label
        .attr("for", "import-token")
        .children(
          "GitHub token (optional: raises GitHub's rate limit for the issues)",
        ),
      h.input.attrs({
        id: "import-token",
        name: "token",
        type: "password",
        autocomplete: "off",
        maxlength: "1024",
      }),
      h.button
        .class("primary")
        .attr("type", "submit")
        .children("Import repository"),
    ),
  );
}

// One thing ore does, on the front page for visitors.
function feature<Msg>(h: Html.H<Msg>, title: string, text: string) {
  return h.li
    .key(title)
    .class("feature")
    .children(h.h3(title), h.p.class("muted").children(text));
}

// The repositories a visitor can look around in without an account, as
// cards under the hero's buttons: ore itself and what it is built on, on
// git.wonbyte.dev. Nothing while they load, fail or none are set.
function tryIt<Msg>(
  h: Html.H<Msg>,
  featured: AsyncResult.AsyncResult<Featured, ApiError>,
) {
  if (!AsyncResult.isSuccess(featured) || featured.value.repos.length === 0)
    return null;
  return h.section
    .class("try-it")
    .attr("aria-labelledby", "try-it")
    .children(
      h.h2.attr("id", "try-it").children("Look around"),
      h.p
        .class("muted")
        .children(
          "These repositories are public: browse their code, history, issues, pull requests and CI runs without an account.",
        ),
      h.ul.class("try-it-list").children(
        featured.value.repos.map((repo) =>
          h.li
            .key(`${repo.owner}/${repo.name}`)
            .class("try-it-card")
            .children(
              h.a
                .attr(
                  "href",
                  AppRoute.Repo.href({
                    params: { owner: repo.owner, name: repo.name },
                  }),
                )
                .children(
                  h.span.class("try-it-owner").children(`${repo.owner} /`),
                  " ",
                  h.strong(repo.name),
                ),
              repo.description === ""
                ? null
                : h.p.class("muted").children(repo.description),
            ),
        ),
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
    // For a visitor: the repositories to look around in.
    featured: {
      query: ListFeatured,
      args: ({ queries }) =>
        AsyncResult.isSuccess(queries.me) && queries.me.value === null
          ? {}
          : undefined,
    },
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
                  h.summary.attr("data-hotkey", "c").children("New repository"),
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
            ? h.section.class("hero").children(
                h.h1.class("hero-title").children("Your code, at the edge."),
                h.p
                  .class("hero-lead")
                  .children(
                    "ore is a git host that runs entirely on Cloudflare: repositories, pull requests, issues, reviews and CI, close to everyone who works on them.",
                  ),
                h.p.class("hero-actions").children(
                  h.a
                    .class("button primary")
                    .attr("href", AppRoute.Login.href({ search: {} }))
                    .children("Sign in"),
                  h.a
                    .class("button")
                    .attr("href", AppRoute.Explore.href({ search: {} }))
                    .children("Explore repositories"),
                ),
                tryIt(h, h.queries.featured),
                h.ul
                  .class("features")
                  .children(
                    feature(
                      h,
                      "Git over HTTPS",
                      "Push, fetch and clone with the tools you already use.",
                    ),
                    feature(
                      h,
                      "Reviews that read well",
                      "Line comments, suggestions, required approvals and auto-merge.",
                    ),
                    feature(
                      h,
                      "Issues and milestones",
                      "Labels, assignees, pinned and transferred issues, all linked.",
                    ),
                    feature(
                      h,
                      "Built-in CI",
                      "Checks run on every push and gate merges through branch protection.",
                    ),
                  ),
              )
            : h.div(
                h.header.class("dashboard-head").children(
                  h.div(
                    h.h1.children(`Welcome back, ${value.user.login}`),
                    h.p.class("muted").children("Pick up where you left off."),
                  ),
                  h.nav
                    .class("quick-links")
                    .attr("aria-label", "Shortcuts")
                    .children(
                      h.a
                        .class("button quiet")
                        .attr("href", AppRoute.Work.href({ search: {} }))
                        .children("Your work"),
                      h.a
                        .class("button quiet")
                        .attr("href", AppRoute.Notifications.href({}))
                        .children("Notifications"),
                      h.a
                        .class("button quiet")
                        .attr("href", AppRoute.Stars.href({ search: {} }))
                        .children("Your stars"),
                      h.a
                        .class("button quiet")
                        .attr("href", AppRoute.Explore.href({ search: {} }))
                        .children("Explore"),
                    ),
                ),
                formError(h, h.props.error),
                h.props.done === "repo-deleted"
                  ? h.p.attr("role", "status").children("Repository deleted.")
                  : null,
                newRepo === null
                  ? null
                  : h.div.class("dashboard-new").children(newRepo),
                OwnerPage(h, {
                  key: value.user.login,
                  props: { owner: value.user.login, embedded: true },
                }),
              ),
      });
    },
  })
  .pipe(
    Component.provide([
      CurrentUser.layer,
      CurrentSession.layer,
      ListFeatured.layer,
    ]),
  );
