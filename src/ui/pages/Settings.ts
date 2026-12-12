// The signed-in user's settings: their tokens, connected apps, SSH keys, passkeys,
// authenticator app, recovery codes and two-factor sign-in, and the GitHub account they may sign in with. Every change is a plain form post from this
// page; a new token's secret is shown once, on the page that answers
// its form (src/api/forms.ts), never here.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetEmail,
  GetTwoFactor,
  LinkedGithub,
  ListInvites,
  ListOAuthGrants,
  ListPasskeys,
  ListSshKeys,
  ListTokens,
} from "../api";
import {
  INVITE_DAYS,
  MAX_INVITE_NOTE,
  MAX_PASSKEY_NAME,
} from "../../catalog/limits";
import type { EmailSettings as EmailSettingsSchema, Invites } from "../domain";
import { AppRoute } from "../routes";
import { date, failed, formError, loading, writeForm } from "../views";
import { TotpSetup } from "./TotpSetup";

// The longest label the API takes (MAX_LABEL in src/api/handlers.ts), and
// the longest lifetime (MAX_TOKEN_DAYS).
const MAX_LABEL = 100;
const MAX_TOKEN_DAYS = 365;

// A token's restrictions (src/auth/pat.ts PAT_ACTIONS), as the form
// offers them.
const TOKEN_ACTIONS = [
  "contents:write",
  "pulls:write",
  "issues:write",
  "ci:read",
  "ci:write",
] as const;

// A token's restrictions in words, or null for an unrestricted one.
function restrictionText(token: {
  readonly repositories?: readonly string[] | null | undefined;
  readonly actions?: readonly string[] | null | undefined;
}): string | null {
  const parts = [
    token.repositories === null || token.repositories === undefined
      ? null
      : `only ${token.repositories.join(", ")}`,
    token.actions === null || token.actions === undefined
      ? null
      : `actions ${token.actions.join(", ")}`,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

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
  revoked: "Token revoked.",
  "app-revoked": "App disconnected. Its tokens no longer work.",
  "key-added": "SSH key added.",
  "key-deleted": "SSH key deleted.",
  "passkey-added": "Passkey added. You can now sign in with it.",
  "passkey-deleted": "Passkey deleted.",
  "two-factor": "Two-factor sign-in changed.",
  "totp-added":
    "Authenticator app set up. Its codes now answer two-factor sign-in.",
  "totp-deleted": "Authenticator app removed.",
  "invite-revoked": "Invitation revoked.",
  "email-sent": "Code sent. Enter it below to use that address.",
  "email-verified": "Email address confirmed. Notifications go there now.",
  "email-notify": "Email notifications changed.",
  "email-deleted": "Email address removed. ore sends it nothing more.",
};

type Email = typeof EmailSettingsSchema.Type;

const NOTIFY_LABELS = {
  participating:
    "Participating: mentions, review requests and threads you take part in",
  all: "All: also everything in repositories you watch",
  off: "Off: send no notifications",
} as const;

// The address (set only once its code is entered) and what is sent to
// it. Changing the address needs an admin-scoped session; what is sent,
// any session that writes.
function emailSection<Msg>(
  h: Html.H<Msg>,
  email: Email,
  csrf: string | null,
  admin: string | null,
) {
  if (!email.available)
    return h.p
      .class("muted")
      .children(
        "Email is not set up on this server: notifications show only in ore.",
      );
  return h.div.class("email-settings").children(
    email.address === null
      ? h.p
          .class("muted")
          .children("No email address: notifications show only in ore.")
      : h.p.children(
          "Notifications go to ",
          h.strong(email.address),
          email.verifiedAt === null
            ? "."
            : `, confirmed ${date(email.verifiedAt)}.`,
        ),
    email.pending === null || admin === null
      ? null
      : writeForm(
          h,
          "/settings/email/verify",
          admin,
          h.label
            .attr("for", "email-code")
            .children(`Code sent to ${email.pending.address}`),
          h.input.attrs({
            id: "email-code",
            name: "code",
            required: "",
            inputmode: "numeric",
            autocomplete: "one-time-code",
            pattern: "[0-9 ]{6,7}",
            maxlength: "7",
            placeholder: "123456",
          }),
          h.button.class("primary").attr("type", "submit").children("Confirm"),
        ),
    email.address === null || csrf === null
      ? null
      : writeForm(
          h,
          "/settings/email/notify",
          csrf,
          h.fieldset.children(
            h.legend("Email me"),
            ...(["participating", "all", "off"] as const).map((value) =>
              h.label.class("radio").children(
                h.input.attrs({
                  type: "radio",
                  name: "notify",
                  value,
                  checked: email.notify === value ? "" : undefined,
                }),
                ` ${NOTIFY_LABELS[value]}`,
              ),
            ),
          ),
          h.button.attr("type", "submit").children("Save"),
        ),
    admin === null
      ? h.p
          .class("muted")
          .children(
            "Changing your email address needs a session started with an admin-scoped token.",
          )
      : h.details.class("new").children(
          h.summary(
            email.address === null
              ? "Add an email address"
              : "Change email address",
          ),
          writeForm(
            h,
            "/settings/email",
            admin,
            h.label.attr("for", "email-address").children("Email address"),
            h.input.attrs({
              id: "email-address",
              name: "address",
              type: "email",
              required: "",
              maxlength: "254",
              autocomplete: "email",
            }),
            h.p
              .class("muted")
              .children(
                "ore sends a 6-digit code to it; the address is used once the code is entered here.",
              ),
            h.button
              .class("primary")
              .attr("type", "submit")
              .children("Send code"),
          ),
        ),
    email.address === null || admin === null
      ? null
      : writeForm(
          h,
          "/settings/email/delete",
          admin,
          h.button
            .class("quiet")
            .attr("type", "submit")
            .children("Remove email address"),
        ),
  );
}

type InviteRow = (typeof Invites.Type)["invites"][number];

// Making invitations, and the ones made: a new one's link shows once, on
// the page that answers the form, as a new token does.
function invitations<Msg>(
  h: Html.H<Msg>,
  invites: ReadonlyArray<InviteRow>,
  csrf: string,
) {
  const pending = invites.filter((invite) => invite.state === "pending");
  const settled = invites.filter((invite) => invite.state !== "pending");
  const row = (invite: InviteRow) =>
    h.li
      .key(invite.id)
      .children(
        h.strong(invite.note ?? "(no note)"),
        invite.org === null
          ? ""
          : ` · joins ${invite.org.name} as ${invite.org.role}`,
        h.p
          .class("muted")
          .children(
            `${invite.createdBy === null ? "by the operator" : `by ${invite.createdBy}`} on ${date(invite.createdAt)} · ${
              invite.state === "used"
                ? `used by ${invite.usedBy ?? "?"} on ${date(invite.usedAt ?? invite.createdAt)}`
                : invite.state === "expired"
                  ? `expired ${date(invite.expiresAt)}`
                  : `expires ${date(invite.expiresAt)}`
            }`,
          ),
        invite.state === "pending"
          ? writeForm(
              h,
              `/settings/invitations/${invite.id}/revoke`,
              csrf,
              h.button.attr("type", "submit").children("Revoke"),
            )
          : null,
      );
  return h.div.class("invitations").children(
    h.h2("Invitations"),
    h.p
      .class("muted")
      .children(
        "An invitation is a link that makes one account. Send it to the person you are inviting; it works once.",
      ),
    pending.length === 0
      ? h.p.class("muted").children("No open invitations.")
      : h.ul.class("list").children(pending.map(row)),
    h.details.class("new").children(
      h.summary("New invitation"),
      writeForm(
        h,
        "/settings/invitations",
        csrf,
        h.label.attr("for", "invite-note").children("Note (who it is for)"),
        h.input.attrs({
          id: "invite-note",
          name: "note",
          maxlength: String(MAX_INVITE_NOTE),
          placeholder: "Ada, from the conference",
        }),
        h.label
          .attr("for", "invite-org")
          .children("Organization to join (optional)"),
        h.input.attrs({
          id: "invite-org",
          name: "org",
          maxlength: "63",
          autocomplete: "off",
          spellcheck: "false",
        }),
        h.select
          .attrs({ name: "role", "aria-label": "Role in the organization" })
          .children(
            h.option.attr("value", "member").children("member"),
            h.option.attr("value", "admin").children("admin"),
          ),
        h.input.attrs({
          type: "number",
          name: "expiresInDays",
          min: "1",
          max: "30",
          placeholder: `Days to live (${INVITE_DAYS})`,
          "aria-label": `Days to live (empty: ${INVITE_DAYS})`,
        }),
        h.button
          .class("primary")
          .attr("type", "submit")
          .children("Create invitation link"),
      ),
    ),
    settled.length === 0
      ? null
      : h.details.children(
          h.summary(`Used and expired (${settled.length})`),
          h.ul.class("list").children(settled.map(row)),
        ),
  );
}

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
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    tokens: { query: ListTokens, args: () => ({}) },
    apps: { query: ListOAuthGrants, args: () => ({}) },
    keys: { query: ListSshKeys, args: () => ({}) },
    passkeys: { query: ListPasskeys, args: () => ({}) },
    twoFactor: { query: GetTwoFactor, args: () => ({}) },
    github: { query: LinkedGithub, args: () => ({}) },
    invites: { query: ListInvites, args: () => ({}) },
    email: { query: GetEmail, args: () => ({}) },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Settings")],
    view: (h) => {
      const error = known(ERRORS, h.props.error);
      const done = known(DONE, h.props.done);
      // Tokens are created and revoked only from an admin-scoped session,
      // as in the API: its CSRF token, or null.
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const admin =
        session !== null && session.scope === "admin" ? session.csrf : null;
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
        error === undefined ? formError(h, h.props.error) : null,
        done === undefined ? null : h.p.attr("role", "status").children(done),
        h.p.class("settings-links").children(
          h.a
            .attr("href", AppRoute.SavedReplies.href({ search: {} }))
            .children("Saved replies"),
          h.a
            .attr("href", AppRoute.Stars.href({ search: {} }))
            .children("Stars"),
          h.a
            .attr("href", AppRoute.Notifications.href())
            .children("Notifications"),
          // A site administrator's admin-scoped session lists invitations.
          AsyncResult.isSuccess(h.queries.invites)
            ? h.a
                .attr("href", AppRoute.Admin.href({ search: {} }))
                .children("Administration")
            : null,
        ),
        h.h2("Tokens"),
        AsyncResult.match(h.queries.tokens, {
          onInitial: () => loading(h, "your tokens"),
          onFailure: (result) =>
            failed(h, result, "page", AppRoute.Settings.href({ search: {} })),
          onSuccess: ({ value }) =>
            value.tokens.length === 0
              ? h.p.class("muted").children("No tokens.")
              : h.ul.class("list").children(
                  value.tokens.map((token) =>
                    h.li.key(token.id).children(
                      h.strong(token.label === "" ? "(no label)" : token.label),
                      ` · ${token.scope}`,
                      token.current === true ? " · this session's token" : "",
                      h.p
                        .class("muted")
                        .children(
                          `created ${date(token.createdAt)} · ${token.expiresAt === null ? "does not expire" : `expires ${date(token.expiresAt)}`}`,
                        ),
                      restrictionText(token) === null
                        ? null
                        : h.p.class("muted").children(restrictionText(token)),
                      // Revoking the session's own token signs out:
                      // that is what signing out is for.
                      admin === null || token.current === true
                        ? null
                        : writeForm(
                            h,
                            `/settings/tokens/${token.id}/revoke`,
                            admin,
                            h.button.attr("type", "submit").children("Revoke"),
                          ),
                    ),
                  ),
                ),
        }),
        admin === null
          ? h.p
              .class("muted")
              .children(
                "Creating and revoking tokens needs a session started with an admin-scoped token.",
              )
          : h.details.class("new").children(
              h.summary("New token"),
              writeForm(
                h,
                "/settings/tokens",
                admin,
                h.label.attr("for", "token-label").children("Label"),
                h.input.attrs({
                  id: "token-label",
                  name: "label",
                  maxlength: String(MAX_LABEL),
                }),
                h.select
                  .attrs({ name: "scope", "aria-label": "Scope" })
                  .children(
                    h.option.attr("value", "read").children("read"),
                    h.option.attr("value", "write").children("write"),
                    h.option.attr("value", "admin").children("admin"),
                  ),
                h.input.attrs({
                  type: "number",
                  name: "expiresInDays",
                  min: "1",
                  max: String(MAX_TOKEN_DAYS),
                  placeholder: "Days to live",
                  "aria-label":
                    "Days to live (empty: as long as this session's token)",
                }),
                h.input.attrs({
                  type: "number",
                  name: "expiresInHours",
                  min: "1",
                  max: String(MAX_TOKEN_DAYS * 24),
                  placeholder: "or hours to live",
                  "aria-label": "Hours to live, in place of days",
                }),
                h.label
                  .attr("for", "token-repositories")
                  .children(
                    "Only these repositories (owner/name, separated by spaces or commas; empty: all you can reach)",
                  ),
                h.input.attrs({
                  id: "token-repositories",
                  name: "repositories",
                }),
                h.fieldset.children(
                  h.legend(
                    "Only these actions (none ticked: all the scope allows; any ticked: scope read or write)",
                  ),
                  ...TOKEN_ACTIONS.map((action) =>
                    h.label.children(
                      h.input.attrs({
                        type: "checkbox",
                        name: "actions",
                        value: action,
                      }),
                      ` ${action}`,
                    ),
                  ),
                ),
                h.button
                  .class("primary")
                  .attr("type", "submit")
                  .children("Create token"),
              ),
            ),
        h.h2("Connected apps"),
        h.p
          .class("muted")
          .children(
            "Apps you connected to ore's MCP server over OAuth (an MCP client such as Claude). Each acts as you, within the access you approved, until you disconnect it.",
          ),
        AsyncResult.match(h.queries.apps, {
          onInitial: () => loading(h, "your connected apps"),
          onFailure: (result) =>
            failed(h, result, "page", AppRoute.Settings.href({ search: {} })),
          onSuccess: ({ value }) =>
            value.grants.length === 0
              ? h.p.class("muted").children("No connected apps.")
              : h.ul
                  .class("list")
                  .children(
                    value.grants.map((app) =>
                      h.li
                        .key(app.id)
                        .children(
                          h.strong(app.clientName),
                          ` · ${app.scope}`,
                          h.p
                            .class("muted")
                            .children(
                              `${app.verifiedHost === null ? "unverified" : `from ${app.verifiedHost}`} · returns to ${app.redirectHost} · connected ${date(app.createdAt)}${app.refreshedAt === null ? "" : ` · last renewed ${date(app.refreshedAt)}`}`,
                            ),
                          restrictionText(app) === null
                            ? null
                            : h.p.class("muted").children(restrictionText(app)),
                          session === null
                            ? null
                            : writeForm(
                                h,
                                `/settings/apps/${app.id}/revoke`,
                                session.csrf,
                                h.button
                                  .attr("type", "submit")
                                  .children("Disconnect"),
                              ),
                        ),
                    ),
                  ),
        }),
        h.h2("SSH keys"),
        h.p
          .class("muted")
          .children(
            "Your keys push and fetch over SSH, and verify the commits you sign with them (git config gpg.format ssh) when the committer email is your verified address.",
          ),
        AsyncResult.match(h.queries.keys, {
          onInitial: () => loading(h, "your SSH keys"),
          onFailure: (result) =>
            failed(h, result, "page", AppRoute.Settings.href({ search: {} })),
          onSuccess: ({ value }) =>
            value.keys.length === 0
              ? h.p.class("muted").children("No SSH keys.")
              : h.ul
                  .class("list", "ssh-keys")
                  .children(
                    value.keys.map((key) =>
                      h.li
                        .key(key.id)
                        .children(
                          h.strong(key.title),
                          h.p.children(
                            h.code(key.fingerprint),
                            h.span
                              .class("muted")
                              .children(
                                ` · ${key.type} · added ${date(key.createdAt)}`,
                              ),
                          ),
                          admin === null
                            ? null
                            : writeForm(
                                h,
                                `/settings/keys/${key.id}/delete`,
                                admin,
                                h.button
                                  .attr("type", "submit")
                                  .children("Delete"),
                              ),
                        ),
                    ),
                  ),
        }),
        admin === null
          ? h.p
              .class("muted")
              .children(
                "Adding and deleting SSH keys needs a session started with an admin-scoped token.",
              )
          : h.details.class("new").children(
              h.summary("New SSH key"),
              writeForm(
                h,
                "/settings/keys",
                admin,
                h.label.attr("for", "key-title").children("Title"),
                h.input.attrs({
                  id: "key-title",
                  name: "title",
                  maxlength: "100",
                  placeholder: "Laptop",
                }),
                h.label
                  .attr("for", "key-text")
                  .children("Public key (the .pub file's line)"),
                h.textarea.attrs({
                  id: "key-text",
                  name: "key",
                  required: "",
                  rows: "4",
                  spellcheck: "false",
                  placeholder: "ssh-ed25519 AAAA... you@host",
                }),
                h.button
                  .class("primary")
                  .attr("type", "submit")
                  .children("Add SSH key"),
              ),
            ),
        h.h2("Passkeys"),
        AsyncResult.match(h.queries.passkeys, {
          onInitial: () => loading(h, "your passkeys"),
          onFailure: (result) =>
            failed(h, result, "page", AppRoute.Settings.href({ search: {} })),
          onSuccess: ({ value }) =>
            h.div(
              value.passkeys.length === 0
                ? h.p
                    .class("muted")
                    .children(
                      "No passkeys. A passkey signs you in with your device's lock (a fingerprint, face or PIN) instead of a token.",
                    )
                : h.ul
                    .class("list", "passkeys")
                    .children(
                      value.passkeys.map((passkey) =>
                        h.li
                          .key(passkey.id)
                          .children(
                            h.strong(passkey.name),
                            h.p
                              .class("muted")
                              .children(
                                `added ${date(passkey.createdAt)} · ${passkey.lastUsedAt === undefined ? "never used" : `last used ${date(passkey.lastUsedAt)}`}`,
                              ),
                            admin === null
                              ? null
                              : writeForm(
                                  h,
                                  `/settings/passkeys/${passkey.id}/delete`,
                                  admin,
                                  h.button
                                    .attr("type", "submit")
                                    .children("Delete"),
                                ),
                          ),
                      ),
                    ),
            ),
        }),
        admin === null
          ? h.p
              .class("muted")
              .children(
                "Adding and deleting passkeys needs a session started with an admin-scoped token.",
              )
          : h.details.class("new", "passkey-only").children(
              h.summary("New passkey"),
              h.form
                .class("write", "passkey-form")
                .attrs({
                  method: "post",
                  action: "/settings/passkeys",
                  "data-passkey": "register",
                })
                .children(
                  h.input.attrs({ type: "hidden", name: "csrf", value: admin }),
                  h.input.attrs({
                    type: "hidden",
                    name: "credential",
                    value: "",
                  }),
                  h.label.attr("for", "passkey-name").children("Name"),
                  h.input.attrs({
                    id: "passkey-name",
                    name: "name",
                    maxlength: String(MAX_PASSKEY_NAME),
                    placeholder: "Laptop",
                    autocomplete: "off",
                  }),
                  h.button
                    .class("primary")
                    .attr("type", "submit")
                    .children("Add passkey"),
                  h.p.class("passkey-status", "muted").attrs({
                    "data-passkey-status": "",
                    "aria-live": "polite",
                  }),
                ),
            ),
        h.h2.id("two-factor").children("Two-factor sign-in"),
        AsyncResult.match(h.queries.twoFactor, {
          onInitial: () => loading(h, "your two-factor sign-in"),
          onFailure: (result) =>
            failed(
              h,
              result,
              "two-factor sign-in",
              AppRoute.Settings.href({ search: {} }),
            ),
          onSuccess: ({ value }) => {
            const factors = value.passkeys > 0 || value.totp !== null;
            return h.div.class("two-factor").children(
              h.p(
                value.required
                  ? "On: signing in to the web UI with a token or GitHub also asks for a passkey or a code from your authenticator app."
                  : "Off: a token or GitHub account signs in to the web UI on its own.",
              ),
              h.p
                .class("muted")
                .children(
                  "Tokens used directly with the API or git are not affected.",
                ),
              admin === null
                ? null
                : !factors && !value.required
                  ? h.p
                      .class("muted")
                      .children(
                        "Add a passkey or an authenticator app to turn it on.",
                      )
                  : writeForm(
                      h,
                      "/settings/two-factor",
                      admin,
                      h.input.attrs({
                        type: "hidden",
                        name: "required",
                        value: value.required ? "off" : "on",
                      }),
                      h.button
                        .attr("class", value.required ? undefined : "primary")
                        .attr("type", "submit")
                        .children(
                          value.required
                            ? "Turn off two-factor sign-in"
                            : "Turn on two-factor sign-in",
                        ),
                    ),
              h.h3("Authenticator app"),
              value.totp !== null
                ? h.div
                    .class("totp-state")
                    .children(
                      h.p(
                        `Set up ${date(value.totp.createdAt)}. Its six-digit codes answer two-factor sign-in.`,
                      ),
                      admin === null
                        ? null
                        : writeForm(
                            h,
                            "/settings/totp/delete",
                            admin,
                            h.button
                              .attr("type", "submit")
                              .children("Remove authenticator app"),
                          ),
                    )
                : admin === null
                  ? h.p
                      .class("muted")
                      .children(
                        "Setting up an authenticator app needs a session started with an admin-scoped token.",
                      )
                  : h.div(
                      h.p
                        .class("muted")
                        .children(
                          "An app on your phone that shows a new six-digit code every 30 seconds.",
                        ),
                      TotpSetup(h, {
                        key: "totp-setup",
                        props: { csrf: admin },
                      }),
                    ),
              h.h3("Recovery codes"),
              h.p(
                value.recoveryCodes === 0
                  ? "None. Recovery codes sign you in once each when your passkeys and app are out of reach."
                  : `${value.recoveryCodes} left. Each signs you in once when your passkeys and app are out of reach.`,
              ),
              admin === null || !factors
                ? null
                : writeForm(
                    h,
                    "/settings/recovery-codes",
                    admin,
                    h.button
                      .attr("type", "submit")
                      .children(
                        value.recoveryCodes === 0
                          ? "Make recovery codes"
                          : "Make new recovery codes",
                      ),
                  ),
              admin === null || !factors || value.recoveryCodes === 0
                ? null
                : h.p.class("muted").children("New codes end the old ones."),
            );
          },
        }),
        h.h2("Email"),
        AsyncResult.match(h.queries.email, {
          onInitial: () => loading(h, "your email settings"),
          onFailure: (result) =>
            failed(h, result, "page", AppRoute.Settings.href({ search: {} })),
          onSuccess: ({ value }) =>
            emailSection(h, value, session?.csrf ?? null, admin),
        }),
        h.h2("Organizations"),
        admin === null
          ? h.p
              .class("muted")
              .children(
                "Creating an organization needs a session started with an admin-scoped token.",
              )
          : writeForm(
              h,
              "/settings/orgs",
              admin,
              h.label.attr("for", "org-name").children("New organization"),
              h.input.attrs({
                id: "org-name",
                name: "name",
                required: "",
                maxlength: "63",
                pattern: "[a-z0-9][a-z0-9._\\-]*",
                title: "Lower case letters, digits, '.', '_' or '-'",
                autocomplete: "off",
              }),
              h.button
                .class("primary")
                .attr("type", "submit")
                .children("Create organization"),
            ),
        h.p
          .class("muted")
          .children(
            "An organization's page links to its members for those who belong to it.",
          ),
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
        // Site administrators only: anyone else's list is refused, and
        // the section does not show.
        AsyncResult.isSuccess(h.queries.invites) && admin !== null
          ? invitations(h, h.queries.invites.value.invites, admin)
          : null,
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      ListTokens.layer,
      ListOAuthGrants.layer,
      ListSshKeys.layer,
      ListPasskeys.layer,
      GetTwoFactor.layer,
      LinkedGithub.layer,
      ListInvites.layer,
      GetEmail.layer,
    ]),
  );
