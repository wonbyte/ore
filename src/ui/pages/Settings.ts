// The signed-in user's settings: the GitHub account they may sign in
// with. Linking and unlinking are plain form posts from this page.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { LinkedGithub } from "../api";
import { AppRoute } from "../routes";
import { date, failed, loading } from "../views";

// Fixed codes only, as on the sign-in page.
const ERRORS: Record<string, string> = {
  "github-taken": "That GitHub account is linked to another ore account.",
  "github-denied": "GitHub did not grant access.",
  "github-failed": "Linking the GitHub account failed. Try again.",
  "github-off": "Signing in with GitHub is not set up on this server.",
  "github-scope":
    "Linking a GitHub account needs a session started with an admin-scoped token.",
};
const DONE: Record<string, string> = {
  linked: "GitHub account linked. You can now sign in with GitHub.",
  unlinked: "GitHub account unlinked.",
};

function known(table: Record<string, string>, code: string | undefined) {
  return code !== undefined && Object.hasOwn(table, code)
    ? table[code]
    : undefined;
}

export const SettingsPage = Html.component({
  name: "SettingsPage",
  props: Schema.Struct({
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { github: { query: LinkedGithub, args: () => ({}) } },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Settings")],
    view: (h) => {
      const error = known(ERRORS, h.props.error);
      const done = known(DONE, h.props.done);
      const form = (action: string, label: string) =>
        h.form
          .attr("method", "post")
          .attr("action", action)
          .children(h.button.attr("type", "submit").children(label));
      return h.section.class("narrow").children(
        h.h1("Settings"),
        error === undefined
          ? null
          : h.p.attr("role", "alert").class("error").children(error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        h.h2("GitHub account"),
        AsyncResult.match(h.queries.github, {
          onInitial: () => loading(h, "your GitHub account"),
          onFailure: (result) =>
            failed(h, result, "page", AppRoute.Settings.href({ search: {} })),
          onSuccess: ({ value }) =>
            value.account !== null
              ? h.div(
                  h.p(
                    "Linked to ",
                    h.strong(value.account.login),
                    ` on GitHub since ${date(value.account.linkedAt)}.`,
                  ),
                  form("/login/oauth/github/unlink", "Unlink"),
                )
              : value.available
                ? h.div(
                    h.p(
                      "Link a GitHub account to sign in with it. ore reads only its public profile.",
                    ),
                    form("/login/oauth/github/link", "Link GitHub account"),
                  )
                : h.p
                    .class("muted")
                    .children(
                      "Signing in with GitHub is not set up on this server.",
                    ),
        }),
      );
    },
  })
  .pipe(Component.provide(LinkedGithub.layer));
