// An organisation's members and teams. Members see who belongs and its
// teams; its admins, with a session from an admin-scoped token, add
// people, change their role and remove them, and create teams (form
// posts, src/api/forms.ts). The API decides who may, and keeps at least
// one admin. Its admins also read its audit log (OrgAuditPage).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetOrg,
  ListOrgMembers,
  ListOrgTeams,
  OrgAuditQuery,
} from "../api";
import type { AuditEntry } from "../domain";
import { AppRoute } from "../routes";
import { failed, formError, loading, pager, writeForm } from "../views";

const DONE: Record<string, string> = {
  created: "Organization created. You are its admin.",
  members: "Members updated.",
  "team-deleted": "Team deleted.",
  "two-factor-on":
    "Two-factor sign-in is now required: members without it keep their membership but lose access until they turn it on.",
  "two-factor-off": "Two-factor sign-in is no longer required.",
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
        AsyncResult.isSuccess(h.queries.org) &&
          h.queries.org.value.twoFactorBlocked
          ? h.p
              .class("warning-banner")
              .attr("role", "note")
              .children(
                `${org} requires two-factor sign-in. Until you `,
                h.a
                  .attr(
                    "href",
                    `${AppRoute.Settings.href({ search: {} })}#two-factor`,
                  )
                  .children("turn it on"),
                ", you keep your membership but have no access to its repositories, teams or settings.",
              )
          : null,
        AsyncResult.isSuccess(h.queries.org) && h.queries.org.value.mayManage
          ? h.p
              .class("crumbs")
              .children(
                h.a
                  .attr(
                    "href",
                    AppRoute.OrgAudit.href({ params: { org }, search: {} }),
                  )
                  .children("Audit log"),
                h.span
                  .class("muted")
                  .children(
                    " · who changed its members, teams and repositories, and when",
                  ),
              )
          : null,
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
                      member.twoFactor === false
                        ? [
                            " ",
                            h.span
                              .class("badge warn")
                              .attr(
                                "title",
                                "Their sign-ins take no second factor",
                              )
                              .children("no two-factor"),
                          ]
                        : null,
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
                                  "aria-label":
                                    member.login === session.login
                                      ? `Leave ${org}`
                                      : `Remove ${member.login}`,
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
                csrf === null || !AsyncResult.isSuccess(h.queries.org)
                  ? null
                  : (() => {
                      const required = h.queries.org.value.twoFactorRequired;
                      const without = value.members.filter(
                        (member) => member.twoFactor === false,
                      );
                      return h.details
                        .class(required ? null : "danger-zone")
                        .id("two-factor")
                        .children(
                          h.summary(
                            required
                              ? "Two-factor sign-in is required"
                              : "Require two-factor sign-in…",
                          ),
                          h.p.children(
                            required
                              ? "Members and outside collaborators whose sign-ins take no second factor keep their membership and grants, but have no access to the organization's private repositories, teams or settings until they turn it on."
                              : "Members and outside collaborators who have not turned on two-factor sign-in will keep their membership but lose access to the organization's private repositories, teams and settings until they do.",
                          ),
                          h.p
                            .class("muted")
                            .children(
                              "Outside collaborators on its repositories are held to it too, and agents follow their owner's two-factor. Any admin can lift it again, even one it holds back.",
                            ),
                          without.length === 0
                            ? h.p
                                .class("muted")
                                .children(
                                  "Every member has two-factor sign-in on.",
                                )
                            : h.p
                                .class(required ? "muted" : "warning-banner")
                                .children(
                                  `${without.length} member${without.length === 1 ? "" : "s"} without it: ${without.map((member) => member.login).join(", ")}.`,
                                ),
                          writeForm(
                            h,
                            `${base}/two-factor`,
                            csrf,
                            h.input.attrs({
                              type: "hidden",
                              name: "required",
                              value: required ? "false" : "true",
                            }),
                            h.button
                              .class(required ? null : "primary")
                              .attr("type", "submit")
                              .children(
                                required
                                  ? "Stop requiring it"
                                  : "Require two-factor sign-in",
                              ),
                          ),
                        );
                    })(),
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

// What an audit entry says was done, after who did it.
export function auditText(org: string, entry: AuditEntry): string {
  const repo = `${org}/${entry.subject}`;
  const detail = entry.detail ?? "";
  // "login: role" or "team: role".
  const [who = "", role = ""] = detail.split(": ");
  switch (entry.action) {
    case "org.created":
      return "created the organization";
    case "member.added":
      return `added ${entry.subject} as ${detail === "admin" ? "an admin" : "a member"}`;
    case "org.two_factor_required":
      return "required two-factor sign-in of its members";
    case "org.two_factor_optional":
      return "stopped requiring two-factor sign-in";
    case "member.joined": {
      const as = who === "admin" ? "an admin" : "a member";
      return role === ""
        ? `joined as ${as} through an invitation`
        : `joined as ${as} through an invitation from ${role}`;
    }
    case "member.role_changed":
      return `made ${entry.subject} ${detail === "admin" ? "an admin" : "a member"}`;
    case "member.removed":
      return `removed ${entry.subject}`;
    case "team.created":
      return `created the team ${entry.subject}`;
    case "team.updated":
      return detail === ""
        ? `changed the team ${entry.subject}`
        : `changed the team ${entry.subject} (${detail})`;
    case "team.deleted":
      return `deleted the team ${entry.subject}`;
    case "team.member_added":
      return `added ${detail} to the team ${entry.subject}`;
    case "team.member_removed":
      return `removed ${detail} from the team ${entry.subject}`;
    case "repo.created":
      return detail === "" ? `created ${repo}` : `created ${repo} (${detail})`;
    case "repo.imported":
      return `imported ${repo} from ${detail}`;
    case "repo.github_import_started":
      return `started importing ${detail}'s issues and pull requests from GitHub into ${repo}`;
    case "repo.forked":
      return `forked ${detail} as ${repo}`;
    case "repo.deleted":
      return `deleted ${repo}`;
    case "repo.renamed":
      return `renamed ${org}/${detail} to ${repo}`;
    case "repo.transferred_in":
      return `transferred ${detail} here as ${repo}`;
    case "repo.transferred_out":
      return `transferred ${repo} to ${detail}`;
    case "repo.visibility_changed":
      return `made ${repo} ${detail}`;
    case "repo.archived":
      return `archived ${repo}`;
    case "repo.unarchived":
      return `unarchived ${repo}`;
    case "repo.collaborator_set":
      return `gave ${who} ${role} access to ${repo}`;
    case "repo.collaborator_removed":
      return `removed ${detail}'s access to ${repo}`;
    case "repo.team_set":
      return `gave the team ${who} ${role} access to ${repo}`;
    case "repo.team_removed":
      return `removed the team ${detail}'s access to ${repo}`;
    case "repo.secret_allowed":
      return `allowed a secret scanning finding in ${repo} (${detail})`;
    case "repo.secret_revoked":
      return `revoked the allowed finding ${detail} in ${repo}`;
    case "repo.secret_scanning_disabled":
      return `turned off secret scanning for ${repo}`;
    case "repo.secret_scanning_enabled":
      return `turned on secret scanning for ${repo}`;
    case "repo.dependency_alert_dismissed":
      return `dismissed the dependency alert ${detail} in ${repo}`;
    case "repo.dependency_alert_reopened":
      return `reopened the dependency alert ${detail} in ${repo}`;
    case "repo.deploy_key_added":
      return `added the deploy key ${detail} to ${repo}`;
    case "repo.deploy_key_removed":
      return `removed the deploy key ${detail} from ${repo}`;
    case "repo.site_set":
      return `published ${repo}'s site from ${detail}`;
    case "repo.site_removed":
      return `took down ${repo}'s site`;
    case "repo.environment_set":
      return `set up the environment ${detail} of ${repo}`;
    case "repo.environment_removed":
      return `removed the environment ${detail} of ${repo}`;
    case "repo.deployment_approved":
      return `approved a deployment of ${repo} to ${detail}`;
    case "repo.deployment_rejected":
      return `rejected a deployment of ${repo} to ${detail}`;
    default:
      return `${entry.action} ${entry.subject}`;
  }
}

const AUDIT_FILTERS: readonly (readonly [string, string])[] = [
  ["", "Everything"],
  ["member", "Members"],
  ["team", "Teams"],
  ["repo", "Repositories"],
  ["org", "The organization"],
];

// An organisation's audit log, newest first, filtered by who did it and
// what was done; its admins only (the API decides).
export const OrgAuditPage = Html.component({
  name: "OrgAuditPage",
  props: Schema.Struct({
    org: Schema.String,
    before: Schema.optional(Schema.String),
    actor: Schema.optional(Schema.String),
    action: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    // Asked once someone is signed in.
    log: {
      query: OrgAuditQuery,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.session) && queries.session.value !== null
          ? {
              org: props.org,
              ...(props.before ? { before: props.before } : {}),
              ...(props.actor ? { actor: props.actor } : {}),
              ...(props.action ? { action: props.action } : {}),
            }
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Audit log · ${props.org}`)],
    view: (h) => {
      const { org } = h.props;
      const actor = h.props.actor?.trim() || undefined;
      const action = h.props.action || undefined;
      const href = (before: string | undefined) =>
        AppRoute.OrgAudit.href({
          params: { org },
          search: { before, actor, action },
        });
      const here = href(h.props.before);
      const filtered = actor !== undefined || action !== undefined;
      // Signed out is a session of null, not a failure.
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      return h.section(
        h.h1(
          h.a
            .attr("href", AppRoute.Owner.href({ params: { owner: org } }))
            .children(org),
          " · audit log",
        ),
        h.p
          .class("crumbs")
          .children(
            h.a
              .attr(
                "href",
                AppRoute.OrgMembers.href({ params: { org }, search: {} }),
              )
              .children("Members and teams"),
          ),
        session === null
          ? h.p(
              h.a
                .attr("href", AppRoute.Login.href({ search: { next: here } }))
                .children("Sign in"),
              " to see this organization's audit log.",
            )
          : h.div(
              h.form
                .class("audit-filter")
                .attrs({
                  method: "get",
                  action: AppRoute.OrgAudit.href({
                    params: { org },
                    search: {},
                  }),
                  role: "search",
                })
                .children(
                  h.label.attr("for", "audit-actor").children("By"),
                  h.input.attrs({
                    id: "audit-actor",
                    type: "text",
                    name: "actor",
                    autocomplete: "off",
                    placeholder: "anyone",
                    value: actor ?? "",
                  }),
                  h.label.attr("for", "audit-action").children("Showing"),
                  h.select
                    .attrs({ id: "audit-action", name: "action" })
                    .children(
                      ...AUDIT_FILTERS.map(([value, label]) =>
                        h.option
                          .key(value)
                          .attrs({
                            value,
                            ...(value === (action ?? "")
                              ? { selected: "" }
                              : {}),
                          })
                          .children(label),
                      ),
                    ),
                  h.button.attr("type", "submit").children("Filter"),
                  filtered
                    ? h.a
                        .attr(
                          "href",
                          AppRoute.OrgAudit.href({
                            params: { org },
                            search: {},
                          }),
                        )
                        .children("Clear")
                    : null,
                ),
              AsyncResult.match(h.queries.log, {
                onInitial: () => loading(h, "the audit log"),
                onFailure: (result) => failed(h, result, "audit log", here),
                onSuccess: ({ value }) => [
                  value.entries.length === 0
                    ? h.p
                        .class("muted")
                        .children(
                          filtered
                            ? "Nothing matches these filters in this range."
                            : h.props.before === undefined
                              ? "Nothing recorded yet. Changes to members, teams and repositories appear here."
                              : "Nothing older.",
                        )
                    : h.ol.class("list audit").children(
                        ...value.entries.map((entry) =>
                          h.li.key(entry.id).children(
                            h.span(
                              h.a
                                .attr(
                                  "href",
                                  AppRoute.Owner.href({
                                    params: { owner: entry.actor },
                                  }),
                                )
                                .children(h.strong(entry.actor)),
                              ` ${auditText(org, entry)}`,
                            ),
                            h.time
                              .class("muted")
                              .attrs({ datetime: entry.at, title: entry.at })
                              .children(
                                `${entry.at.slice(0, 16).replace("T", " ")} UTC`,
                              ),
                          ),
                        ),
                      ),
                  pager(h, h.props.before, value.next, href),
                ],
              }),
            ),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, OrgAuditQuery.layer]));
