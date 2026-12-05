// Setting up an authenticator app, on /settings: a new secret as a QR code
// to scan (and as text, to type), and a form that stores it once a code
// from the app matches. Its own component so the secret is asked for only
// when it can be used: an admin-scoped session with no app set up.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetTotpSetup } from "../api";
import { qrCode, qrPath } from "../qr";
import { writeForm } from "../views";

// The secret in groups of four, as apps that take it typed show it.
function grouped(secret: string): string {
  return secret.replace(/(.{4})(?=.)/g, "$1 ");
}

export const TotpSetup = Html.component({
  name: "TotpSetup",
  props: Schema.Struct({ csrf: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { setup: { query: GetTotpSetup, args: () => ({}) } },
})
  .make({
    init: () => null,
    update: () => null,
    view: (h) =>
      h.details.class("new", "totp-setup").children(
        h.summary("Set up an authenticator app"),
        AsyncResult.match(h.queries.setup, {
          onInitial: () => h.p.class("muted").children("Making a new secret…"),
          onFailure: () =>
            h.p
              .attr("role", "alert")
              .class("error")
              .children(
                "A new secret could not be made. Reload the page to try again.",
              ),
          onSuccess: ({ value }) => {
            const code = qrCode(value.uri);
            const size = code === null ? 0 : code.size + 8;
            return h.div.class("totp-body").children(
              h.ol
                .class("totp-steps")
                .children(
                  h.li(
                    "Scan this code with an authenticator app (1Password, Google Authenticator, Authy and others).",
                  ),
                  h.li("Type the six-digit code the app shows."),
                ),
              h.div.class("totp-scan").children(
                code === null
                  ? null
                  : h.svg
                      .class("qr")
                      .attrs({
                        viewBox: `0 0 ${size} ${size}`,
                        role: "img",
                        "aria-label":
                          "QR code for your authenticator app: the secret below",
                        "shape-rendering": "crispEdges",
                      })
                      .children(
                        h.path.attrs({
                          d: `M0 0h${size}v${size}H0z`,
                          class: "qr-light",
                        }),
                        h.path.attrs({ d: qrPath(code), class: "qr-dark" }),
                      ),
                h.div
                  .class("totp-secret")
                  .children(
                    h.p.class("muted").children("Can't scan? Type this key:"),
                    h.code
                      .attr("translate", "no")
                      .children(grouped(value.secret)),
                  ),
              ),
              writeForm(
                h,
                "/settings/totp",
                h.props.csrf,
                h.input.attrs({
                  type: "hidden",
                  name: "setup",
                  value: value.setup,
                }),
                h.label.attr("for", "totp-code").children("Code from the app"),
                h.input.attrs({
                  id: "totp-code",
                  name: "code",
                  required: "",
                  inputmode: "numeric",
                  autocomplete: "one-time-code",
                  pattern: "[0-9 ]{6,7}",
                  maxlength: "7",
                  placeholder: "123 456",
                  spellcheck: "false",
                }),
                h.button
                  .class("primary")
                  .attr("type", "submit")
                  .children("Set up authenticator app"),
              ),
            );
          },
        }),
      ),
  })
  .pipe(Component.provide([GetTotpSetup.layer]));
