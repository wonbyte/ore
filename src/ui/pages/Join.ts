// Joining ore (src/api/invites.ts): an invitation link opens this page
// with its code in the fragment, which never reaches a server log;
// ui/join.ts moves it into the form and says who sent it. The person
// picks a username and joins, with or without GitHub. With open sign-up
// on, GitHub alone is enough.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { SignInProviders } from "../api";

// Only a known code shows, in ore's words.
const ERRORS: Record<string, string> = {
  invalid:
    "That invitation was not accepted: it may have expired, been used or been revoked. Ask whoever sent it for a new one.",
  login:
    "Usernames are 1 to 39 lowercase letters, digits and single hyphens, not starting or ending with a hyphen.",
  reserved: "That username is reserved. Pick another.",
  taken: "That username is taken. Pick another.",
  name: "Names are at most 100 characters.",
  "github-off": "Joining with GitHub is not set up on this server.",
  "github-taken":
    "That GitHub account is already linked to an ore account. Sign in instead.",
  "github-denied": "GitHub did not grant access.",
  "github-failed": "Joining with GitHub failed. Try again.",
  "github-expired": "That took too long or was started elsewhere. Try again.",
};

export const JoinPage = Html.component({
  name: "JoinPage",
  props: Schema.Struct({ error: Schema.optional(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { providers: { query: SignInProviders, args: () => ({}) } },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Join ore")],
    view: (h) => {
      const error =
        h.props.error !== undefined && Object.hasOwn(ERRORS, h.props.error)
          ? ERRORS[h.props.error]
          : undefined;
      const providers = AsyncResult.isSuccess(h.queries.providers)
        ? h.queries.providers.value
        : { github: false, signup: false };
      return h.section.class("narrow", "sign-in", "join").children(
        h.h1("Join ore"),
        error === undefined
          ? null
          : h.p.attr("role", "alert").class("error").children(error),
        h.p
          .class("muted", "join-status")
          .attrs({ "data-invite-status": "", "aria-live": "polite" })
          .children(
            providers.signup
              ? "Join with your GitHub account, or with an invitation."
              : "ore is invitation only: open the link you were sent, or paste its code below.",
          ),
        h.form
          .class("stack-form")
          .attrs({ method: "post", action: "/join", "data-join": "" })
          .children(
            h.label.attr("for", "join-token").children("Invitation code"),
            h.input.attrs({
              id: "join-token",
              name: "token",
              type: "password",
              autocomplete: "off",
              spellcheck: "false",
              placeholder: providers.signup
                ? "Not needed with GitHub"
                : "inv_…",
            }),
            h.label.attr("for", "join-login").children("Username"),
            h.input.attrs({
              id: "join-login",
              name: "login",
              required: "",
              autocomplete: "username",
              autocapitalize: "off",
              spellcheck: "false",
              maxlength: "39",
              pattern: "[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}",
              "aria-describedby": "join-login-help",
            }),
            h.p
              .class("muted", "field-help")
              .attr("id", "join-login-help")
              .children(
                "Your address on ore: lowercase letters, digits and hyphens.",
              ),
            h.label.attr("for", "join-name").children("Name (optional)"),
            h.input.attrs({
              id: "join-name",
              name: "name",
              autocomplete: "name",
              maxlength: "100",
            }),
            h.button
              .class("primary")
              .attr("type", "submit")
              .children("Create account"),
            providers.github
              ? h.button
                  .attrs({ type: "submit", formaction: "/join/github" })
                  .children("Create account with GitHub")
              : null,
          ),
        h.p
          .class("sign-in-help")
          .children(
            "After joining, ore shows your first token once. ",
            "Already have an account? ",
            h.a.attr("href", "/login").children("Sign in"),
            ".",
          ),
      );
    },
  })
  .pipe(Component.provide(SignInProviders.layer));
