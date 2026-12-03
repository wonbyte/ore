// Sign in with a personal access token. A plain form that posts to
// /login, so it works before (and without) the script.

import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html } from "effect/ui/html";

export const LoginPage = Html.component({
  name: "LoginPage",
  props: Schema.Struct({
    error: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: () => null,
  head: () => [Head.title("Sign in")],
  view: (h) =>
    h.section.class("narrow").children(
      h.h1("Sign in"),
      // Only a known code shows, in ore's words: a link cannot put text of
      // its choosing on the sign-in page.
      h.props.error === "invalid"
        ? h.p
            .attr("role", "alert")
            .class("error")
            .children("That token was not accepted.")
        : null,
      h.form
        .attr("method", "post")
        .attr("action", "/login")
        .children(
          h.label.attr("for", "token").children("Personal access token"),
          h.input.attrs({
            id: "token",
            name: "token",
            type: "password",
            autocomplete: "current-password",
            required: "",
            spellcheck: "false",
          }),
          h.props.next === undefined
            ? null
            : h.input.attrs({
                type: "hidden",
                name: "next",
                value: h.props.next,
              }),
          h.button.attr("type", "submit").children("Sign in"),
        ),
      h.p
        .class("muted")
        .children(
          "Use a token from POST /api/user/tokens, or ask an administrator for one. The browser keeps a session cookie, never the token.",
        ),
    ),
});
