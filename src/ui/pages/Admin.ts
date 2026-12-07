// Site administration (/settings/admin): what this server has set up,
// and its users, whom a site administrator may make administrators,
// suspend or restore (src/api/admin.ts). Anyone else sees that the page
// is not for them. Invitations live in Settings.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetAdminStatus, ListAdminUsers } from "../api";
import { AppRoute } from "../routes";
import { date, formError, loading, writeForm } from "../views";

const DONE: Record<string, string> = {
  "site-admin": "Administrator rights changed.",
  suspended:
    "Suspended. Every token, session, passkey, SSH key and GitHub link they held is revoked.",
};

const ERRORS: Record<string, string> = {
  conflict:
    "That was not done: you cannot change your own standing, or it was already so.",
};

export const AdminPage = Html.component({
  name: "AdminPage",
  props: Schema.Struct({
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
    after: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    status: { query: GetAdminStatus, args: () => ({}) },
    users: {
      query: ListAdminUsers,
      args: ({ props }) => ({ after: props.after }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Administration")],
    view: (h) => {
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const csrf = session?.scope === "admin" ? session.csrf : null;
      const me = session?.login ?? null;
      const error =
        h.props.error !== undefined && Object.hasOwn(ERRORS, h.props.error)
          ? ERRORS[h.props.error]
          : undefined;
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      if (AsyncResult.isFailure(h.queries.status))
        return h.section
          .class("narrow")
          .children(
            h.h1("Administration"),
            h.p(
              "This page is for site administrators, in a session started with an admin-scoped token.",
            ),
            h.p(
              h.a
                .attr("href", AppRoute.Settings.href({ search: {} }))
                .children("Back to settings"),
            ),
          );
      const status = AsyncResult.isSuccess(h.queries.status)
        ? h.queries.status.value
        : null;
      const on = (value: boolean | string | null, text?: string) =>
        value === false || value === null
          ? h.span.class("muted").children("off")
          : h.span.children(text ?? (typeof value === "string" ? value : "on"));
      return h.section.class("admin").children(
        h.h1("Administration"),
        error === undefined
          ? formError(h, h.props.error)
          : h.p.attr("role", "alert").class("error").children(error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        status === null
          ? loading(h, "the server's status")
          : h.dl
              .class("admin-status")
              .children(
                h.dt("Users"),
                h.dd(`${status.users}${status.usersMore ? "+" : ""}`),
                h.dt("Open invitations"),
                h.dd(
                  `${status.pendingInvites} · `,
                  h.a
                    .attr("href", AppRoute.Settings.href({ search: {} }))
                    .children("manage in settings"),
                ),
                h.dt("Address"),
                h.dd(h.code(status.publicUrl)),
                h.dt("Email"),
                h.dd(on(status.email, status.email ?? undefined)),
                h.dt("GitHub sign-in"),
                h.dd(on(status.github)),
                h.dt("Open sign-up"),
                h.dd(on(status.signup, "anyone with a GitHub account")),
                h.dt("Git over SSH"),
                h.dd(on(status.ssh)),
              ),
        h.h2("Users"),
        csrf === null
          ? h.p
              .class("muted")
              .children(
                "Changing users needs a session started with an admin-scoped token.",
              )
          : null,
        AsyncResult.match(h.queries.users, {
          onInitial: () => loading(h, "users"),
          onFailure: () =>
            h.p
              .attr("role", "alert")
              .class("error")
              .children(
                "The users could not be listed. ",
                h.a.attr("href", "/settings/admin").children("Start over"),
                " or reload.",
              ),
          onSuccess: ({ value }) =>
            h.div.children(
              value.users.length === 0
                ? h.p.class("muted").children("No users listed yet.")
                : h.table.class("admin-users").children(
                    h.thead(
                      h.tr(
                        h.th.attr("scope", "col").children("User"),
                        h.th.attr("scope", "col").children("Joined"),
                        h.th.attr("scope", "col").children("Standing"),
                        h.th.attr("scope", "col").children("Actions"),
                      ),
                    ),
                    h.tbody(
                      value.users.map((user) =>
                        h.tr.key(user.login).children(
                          h.td(
                            h.a
                              .attr("href", `/${user.login}`)
                              .children(h.strong(user.login)),
                            user.name === user.login || user.name === ""
                              ? ""
                              : ` ${user.name}`,
                            user.kind === "agent"
                              ? h.span
                                  .class("muted")
                                  .children(` · agent of ${user.owner ?? "?"}`)
                              : null,
                          ),
                          h.td(date(user.createdAt)),
                          h.td(
                            user.suspended !== null
                              ? h.span
                                  .class("badge", "danger")
                                  .attr(
                                    "title",
                                    `by ${user.suspended.by} on ${date(user.suspended.at)}`,
                                  )
                                  .children("suspended")
                              : user.siteAdmin
                                ? h.span.class("badge").children("site admin")
                                : h.span.class("muted").children("member"),
                          ),
                          h.td.class("actions").children(
                            csrf === null || user.login === me
                              ? null
                              : [
                                  user.suspended === null &&
                                  user.kind !== "agent"
                                    ? writeForm(
                                        h,
                                        `/settings/admin/users/${user.login}/site-admin`,
                                        csrf,
                                        h.input.attrs({
                                          type: "hidden",
                                          name: "siteAdmin",
                                          value: user.siteAdmin
                                            ? "false"
                                            : "true",
                                        }),
                                        h.button
                                          .attr("type", "submit")
                                          .children(
                                            user.siteAdmin
                                              ? "Remove admin"
                                              : "Make admin",
                                          ),
                                      )
                                    : null,
                                  user.suspended === null
                                    ? writeForm(
                                        h,
                                        `/settings/admin/users/${user.login}/suspend`,
                                        csrf,
                                        h.button
                                          .class("danger")
                                          .attr("type", "submit")
                                          .attr(
                                            "aria-label",
                                            `Suspend ${user.login}`,
                                          )
                                          .children("Suspend"),
                                      )
                                    : writeForm(
                                        h,
                                        `/settings/admin/users/${user.login}/restore`,
                                        csrf,
                                        h.button
                                          .attr("type", "submit")
                                          .children("Restore"),
                                      ),
                                ],
                          ),
                        ),
                      ),
                    ),
                  ),
              h.p
                .class("muted")
                .children(
                  "Suspending revokes everything a user holds at once. Restoring gives you a new token to hand them; their old credentials stay revoked.",
                ),
              h.props.after === undefined && value.next === null
                ? null
                : h.nav
                    .class("pager")
                    .attr("aria-label", "Pages")
                    .children(
                      h.props.after === undefined
                        ? null
                        : h.a
                            .attr("href", AppRoute.Admin.href({ search: {} }))
                            .children("First"),
                      value.next === null
                        ? null
                        : h.a
                            .attr(
                              "href",
                              AppRoute.Admin.href({
                                search: { after: value.next },
                              }),
                            )
                            .children("Next"),
                    ),
            ),
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetAdminStatus.layer,
      ListAdminUsers.layer,
    ]),
  );
