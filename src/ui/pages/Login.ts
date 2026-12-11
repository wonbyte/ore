// Sign in with a personal access token, a passkey, or a linked GitHub
// account when that is on. The token form and the GitHub link are plain,
// so both work before (and without) the script; a passkey needs it
// (ui/passkeys.ts fills the form's credential, then posts it).
//
// LoginVerifyPage asks for the second factor that two-factor sign-in
// wants after a token or GitHub sign-in: a passkey, a code from an
// authenticator app, or a recovery code.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetSecondFactor, SignInProviders } from "../api";

// Only a known code shows, in ore's words: a link cannot put text of its
// choosing on the sign-in page.
const ERRORS: Record<string, string> = {
  invalid: "That token was not accepted.",
  restricted:
    "That token is restricted to some repositories or actions, for API calls and git only. Sign in with an unrestricted token.",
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

// The icons on the sign-in buttons: drawn in the text colour, hidden from
// screen readers (the button's words say the same).
function keyIcon<Msg>(h: Html.H<Msg>) {
  return h.svg
    .class("icon")
    .attrs({
      viewBox: "0 0 24 24",
      "aria-hidden": "true",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    })
    .children(
      h.path.attr("d", "M12 15a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM10.8 12.2 19 4"),
      h.path.attr("d", "M16 7l2.5 2.5M18.5 4.5 21 7"),
    );
}

function githubIcon<Msg>(h: Html.H<Msg>) {
  return h.svg
    .class("icon")
    .attrs({
      viewBox: "0 0 16 16",
      "aria-hidden": "true",
      fill: "currentColor",
    })
    .children(
      h.path.attr(
        "d",
        "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z",
      ),
    );
}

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
        .attr("class", primary ? "primary" : undefined)
        .attr("type", "submit")
        .children(keyIcon(h), label),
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
            ? h.a
                .class("button")
                .attr(
                  "href",
                  `/login/oauth/github${
                    h.props.next === undefined
                      ? ""
                      : `?next=${encodeURIComponent(h.props.next)}`
                  }`,
                )
                .children(githubIcon(h), "Continue with GitHub")
            : null,
      });
      const hasGithub = github !== null;
      return h.section.class("narrow", "sign-in").children(
        h.h1("Sign in"),
        error === undefined
          ? null
          : h.p.attr("role", "alert").class("error").children(error),
        // Every other way in: one stack of equal buttons.
        h.div
          .class("sign-in-options")
          .children(
            passkeyForm(
              h,
              "signin",
              "/login/passkey",
              h.props.next,
              "Continue with a passkey",
              false,
            ),
            github,
          ),
        // Without the script only GitHub is above: no rule when nothing is.
        h.p
          .class(...(hasGithub ? ["or"] : ["or", "passkey-only"]))
          .children(h.span("or use a token")),
        h.form
          .class("stack-form")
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
          .class("sign-in-help")
          .children(
            "Make a token with ",
            h.code("POST /api/user/tokens"),
            " or ask an administrator. This browser keeps only a session cookie, never the token.",
          ),
        h.p
          .class("sign-in-help")
          .children(
            "New here? ",
            h.a.attr("href", "/join").children("Join ore"),
            " with an invitation",
            AsyncResult.isSuccess(h.queries.providers) &&
              h.queries.providers.value.signup
              ? " or your GitHub account."
              : ".",
          ),
      );
    },
  })
  .pipe(Component.provide(SignInProviders.layer));

const VERIFY_ERRORS: Record<string, string> = {
  passkey: "That passkey was not accepted. Try again.",
  code: "That code was not accepted. Check it and try again.",
  paused:
    "Too many wrong codes. Wait 15 minutes, or use a passkey if you have one.",
};

export const LoginVerifyPage = Html.component({
  name: "LoginVerifyPage",
  props: Schema.Struct({
    error: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { factors: { query: GetSecondFactor, args: () => ({}) } },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Confirm sign-in")],
    view: (h) => {
      const error =
        h.props.error !== undefined &&
        Object.hasOwn(VERIFY_ERRORS, h.props.error)
          ? VERIFY_ERRORS[h.props.error]
          : undefined;
      // Both ways show until the answer says which this account has.
      const factors = AsyncResult.isSuccess(h.queries.factors)
        ? h.queries.factors.value
        : { passkey: true, code: true };
      const passkey = factors.passkey || !factors.code;
      const codeForm = h.form
        .class("stack-form", "code-form")
        .attrs({ method: "post", action: "/login/verify" })
        .children(
          h.label
            .attr("for", "verify-code")
            .children("Authenticator or recovery code"),
          h.input.attrs({
            id: "verify-code",
            name: "code",
            required: "",
            autocomplete: "one-time-code",
            autocapitalize: "off",
            spellcheck: "false",
            maxlength: "16",
            placeholder: "123456",
            autofocus: passkey ? undefined : "",
          }),
          h.props.next === undefined
            ? null
            : h.input.attrs({
                type: "hidden",
                name: "next",
                value: h.props.next,
              }),
          h.button
            .attr("class", passkey ? undefined : "primary")
            .attr("type", "submit")
            .children("Verify code"),
        );
      return h.section
        .class("narrow", "sign-in")
        .children(
          h.h1("Confirm it is you"),
          error === undefined
            ? null
            : h.p.attr("role", "alert").class("error").children(error),
          h.p.children(
            passkey && factors.code
              ? "Two-factor sign-in is on for this account: finish with a passkey or a code."
              : passkey
                ? "Two-factor sign-in is on for this account: finish signing in with one of your passkeys."
                : "Two-factor sign-in is on for this account: finish with a code from your authenticator app.",
          ),
          passkey
            ? passkeyForm(
                h,
                "verify",
                "/login/verify",
                h.props.next,
                "Use a passkey",
                true,
              )
            : null,
          passkey
            ? h.p
                .class("error", "no-script")
                .children(
                  factors.code
                    ? "A passkey needs JavaScript: turn it on and reload, or use a code."
                    : "A passkey needs JavaScript: turn it on and reload.",
                )
            : null,
          passkey && factors.code
            ? h.p.class("or", "passkey-only").children(h.span("or use a code"))
            : null,
          factors.code ? codeForm : null,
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
  })
  .pipe(Component.provide(GetSecondFactor.layer));
