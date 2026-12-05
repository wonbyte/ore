// An organisation's members and teams. Members see who belongs and its
// teams; its admins, with a session from an admin-scoped token, add
// people, change their role and remove them, and create teams (form
// posts, src/api/forms.ts). The API decides who may, and keeps at least
// one admin.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetOrg, ListOrgMembers, ListOrgTeams } from "../api";
import { AppRoute } from "../routes";
import { failed, formError, loading, writeForm } from "../views";

const DONE: Record<string, string> = {
  created: "Organization created. You are its admin.",
  members: "Members updated.",
  "team-deleted": "Team deleted.",
};

const ROLES = ["member", "admin"] as const;

export const OrgMembersPage = Html.component({
  name: "OrgMembersPage",
  props: Schema.Struct({
    org: Schema.String,
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    org: { query: GetOrg, args: ({ props }) => ({ org: props.org }) },
    members: {
      query: ListOrgMembers,
      args: ({ props }) => ({ org: props.org }),
    },
    // Asked once the members list shows the viewer may see them.
    teams: {
      query: ListOrgTeams,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.members) ? { org: props.org } : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Members · ${props.org}`)],
    view: (h) => {
      const { org } = h.props;
      const here = AppRoute.OrgMembers.href({ params: { org }, search: {} });
      const base = `/settings/orgs/${encodeURIComponent(org)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      // As the API: the organisation's admins, from an admin-scoped
      // session.
      const csrf =
        session !== null &&
        session.scope === "admin" &&
        AsyncResult.isSuccess(h.queries.org) &&
        h.queries.org.value.mayManage
          ? session.csrf
          : null;
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      const roleSelect = (id: string, selected: string) =>
        h.select.attrs({ id, name: "role", "aria-label": "Role" }).children(
          ...ROLES.map((role) =>
            h.option
              .key(role)
              .attrs({
                value: role,
                ...(role === selected ? { selected: "" } : {}),
              })
              .children(role),
          ),
        );
      return h.section(
        h.h1(
          h.a
            .attr("href", AppRoute.Owner.href({ params: { owner: org } }))
            .children(org),
          " · members",
        ),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        session === null
          ? h.p(
              h.a
                .attr("href", AppRoute.Login.href({ search: { next: here } }))
                .children("Sign in"),
              " to see this organization's members.",
            )
          : AsyncResult.match(h.queries.members, {
              onInitial: () => loading(h, "members"),
              onFailure: (result) => failed(h, result, "organization", here),
              onSuccess: ({ value }) => [
                h.ul.class("list").children(
                  ...value.members.map((member) =>
                    h.li.key(member.login).children(
                      h.a
                        .attr(
                          "href",
                          AppRoute.Owner.href({
                            params: { owner: member.login },
                          }),
                        )
                        .children(h.strong(member.login)),
                      " ",
                      h.span.class("badge").children(member.role),
                      csrf === null
                        ? null
                        : [
                            writeForm(
                              h,
                              `${base}/members`,
                              csrf,
                              h.input.attrs({
                                type: "hidden",
                                name: "login",
                                value: member.login,
                              }),
                              roleSelect(`role-${member.login}`, member.role),
                              h.button
                                .class("primary")
                                .attrs({
                                  type: "submit",
                                  "aria-label": `Save ${member.login}'s role`,
                                })
                                .children("Save"),
                            ),
                            writeForm(
                              h,
                              `${base}/members/${encodeURIComponent(member.login)}/remove`,
                              csrf,
                              h.button
                                .attrs({
                                  type: "submit",
                                  "aria-label": `Remove ${member.login}`,
                                })
                                .children(
                                  member.login === session.login
                                    ? "Leave"
                                    : "Remove",
                                ),
                            ),
                          ],
                    ),
                  ),
                ),
                csrf === null
                  ? h.p
                      .class("muted")
                      .children(
                        "Its admins manage members, with a session started with an admin-scoped token.",
                      )
                  : writeForm(
                      h,
                      `${base}/members`,
                      csrf,
                      h.input.attrs({
                        type: "hidden",
                        name: "add",
                        value: "1",
                      }),
                      h.label
                        .attr("for", "member-login")
                        .children("Add a member"),
                      h.input.attrs({
                        id: "member-login",
                        name: "login",
                        required: "",
                        autocomplete: "off",
                        placeholder: "login",
                      }),
                      roleSelect("member-role", "member"),
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children("Add"),
                    ),
                h.h2.attr("id", "teams").children("Teams"),
                AsyncResult.match(h.queries.teams, {
                  onInitial: () => loading(h, "teams"),
                  onFailure: (result) => failed(h, result, "teams", here),
                  onSuccess: ({ value: { teams } }) =>
                    teams.length === 0
                      ? h.p
                          .class("muted")
                          .children(
                            "No teams yet. A team groups members so a repository can grant them access together, and CODEOWNERS can name it as @",
                            org,
                            "/team.",
                          )
                      : h.ul.class("list").children(
                          ...teams.map((team) =>
                            h.li.key(team.slug).children(
                              h.a
                                .attr(
                                  "href",
                                  AppRoute.OrgTeam.href({
                                    params: { org, team: team.slug },
                                    search: {},
                                  }),
                                )
                                .children(h.strong(team.name)),
                              " ",
                              h.code
                                .class("muted")
                                .children(`@${org}/${team.slug}`),
                              " ",
                              h.span
                                .class("badge")
                                .children(
                                  team.members === 1
                                    ? "1 member"
                                    : `${team.members} members`,
                                ),
                              team.description === ""
                                ? null
                                : h.p.class("muted").children(team.description),
                            ),
                          ),
                        ),
                }),
                csrf === null
                  ? null
                  : writeForm(
                      h,
                      `${base}/teams`,
                      csrf,
                      h.label.attr("for", "team-name").children("New team"),
                      h.input.attrs({
                        id: "team-name",
                        name: "name",
                        required: "",
                        maxlength: "80",
                        autocomplete: "off",
                        placeholder: "Name",
                      }),
                      h.input.attrs({
                        id: "team-description",
                        name: "description",
                        maxlength: "280",
                        autocomplete: "off",
                        placeholder: "Description (optional)",
                        "aria-label": "Description",
                      }),
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children("Create team"),
                    ),
              ],
            }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetOrg.layer,
      ListOrgMembers.layer,
      ListOrgTeams.layer,
    ]),
  );
