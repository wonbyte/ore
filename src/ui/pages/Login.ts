// Sign in with a personal access token, a passkey, or a linked GitHub
// account when that is on. The token form and the GitHub link are plain,
// so both work before (and without) the script; a passkey needs it
// (ui/passkeys.ts fills the form's credential, then posts it).
//
// LoginVerifyPage asks for the passkey that two-factor sign-in wants
// after a token or GitHub sign-in.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { SignInProviders } from "../api";

// Only a known code shows, in ore's words: a link cannot put text of its
// choosing on the sign-in page.
const ERRORS: Record<string, string> = {
  invalid: "That token was not accepted.",
  "github-off": "Signing in with GitHub is not set up on this server.",
  "github-unlinked":
    "That GitHub account is not linked to an ore account (or its link was revoked). Sign in with a token and link it from your settings.",
  "github-denied": "GitHub did not grant access.",
  "github-failed": "Signing in with GitHub failed. Try again.",
  "github-expired":
    "That sign-in took too long or was started elsewhere. Try again.",
  passkey: "That passkey was not accepted. Try again, or sign in another way.",
  expired: "That sign-in took too long. Sign in again.",
};

// A form the script completes with a passkey: it asks the browser for
// one (with options from /api/auth/passkey-options?purpose=<purpose>),
// puts the answer in `credential`, and posts.
function passkeyForm<Msg>(
  h: Html.H<Msg>,
  purpose: "signin" | "verify",
  action: string,
  next: string | undefined,
  label: string,
  primary: boolean,
) {
  return h.form
    .class("passkey-form")
    .attrs({ method: "post", action, "data-passkey": purpose })
    .children(
      h.input.attrs({ type: "hidden", name: "credential", value: "" }),
      next === undefined
        ? null
        : h.input.attrs({ type: "hidden", name: "next", value: next }),
      h.button
        .class(primary ? "primary" : "passkey-button")
        .attr("type", "submit")
        .children(label),
      h.p
        .class("passkey-status", "muted")
        .attrs({ "data-passkey-status": "", "aria-live": "polite" }),
    );
}

export const LoginPage = Html.component({
  name: "LoginPage",
  props: Schema.Struct({
    error: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { providers: { query: SignInProviders, args: () => ({}) } },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Sign in")],
    view: (h) => {
      const error =
        h.props.error !== undefined && Object.hasOwn(ERRORS, h.props.error)
          ? ERRORS[h.props.error]
          : undefined;
      const github = AsyncResult.match(h.queries.providers, {
        onInitial: () => null,
        onFailure: () => null,
        onSuccess: ({ value }) =>
          value.github
            ? h.p.children(
                h.a
                  .class("button")
                  .attr(
                    "href",
                    `/login/oauth/github${
                      h.props.next === undefined
                        ? ""
                        : `?next=${encodeURIComponent(h.props.next)}`
                    }`,
                  )
                  .children("Sign in with GitHub"),
              )
            : null,
      });
      return h.section.class("narrow", "sign-in").children(
        h.h1("Sign in"),
        error === undefined
          ? null
          : h.p.attr("role", "alert").class("error").children(error),
        github,
        passkeyForm(
          h,
          "signin",
          "/login/passkey",
          h.props.next,
          "Sign in with a passkey",
          false,
        ),
        h.p.class("or", "passkey-only").children(h.span("or use a token")),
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
            h.button
              .class("primary")
              .attr("type", "submit")
              .children("Sign in"),
          ),
        h.p
          .class("muted")
          .children(
            "Use a token from POST /api/user/tokens, or ask an administrator for one. The browser keeps a session cookie, never the token.",
          ),
      );
    },
  })
  .pipe(Component.provide(SignInProviders.layer));

const VERIFY_ERRORS: Record<string, string> = {
  passkey: "That passkey was not accepted. Try again.",
};

export const LoginVerifyPage = Html.component({
  name: "LoginVerifyPage",
  props: Schema.Struct({
    error: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: () => null,
  head: () => [Head.title("Confirm sign-in")],
  view: (h) => {
    const error =
      h.props.error !== undefined && Object.hasOwn(VERIFY_ERRORS, h.props.error)
        ? VERIFY_ERRORS[h.props.error]
        : undefined;
    return h.section
      .class("narrow", "sign-in")
      .children(
        h.h1("Confirm it is you"),
        error === undefined
          ? null
          : h.p.attr("role", "alert").class("error").children(error),
        h.p.children(
          "Two-factor sign-in is on for this account: finish signing in with one of your passkeys.",
        ),
        passkeyForm(
          h,
          "verify",
          "/login/verify",
          h.props.next,
          "Use a passkey",
          true,
        ),
        h.p
          .class("error", "no-script")
          .children("A passkey needs JavaScript: turn it on and reload."),
        h.form
          .class("cancel")
          .attrs({ method: "post", action: "/logout" })
          .children(
            h.button
              .class("quiet")
              .attr("type", "submit")
              .children("Cancel and sign out"),
          ),
      );
  },
});
