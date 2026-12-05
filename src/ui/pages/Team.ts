// One of an organisation's teams: its members, who its organisation's
// members can see. Its admins, with a session from an admin-scoped
// token, add and remove members, rename it and delete it (form posts,
// src/api/forms.ts).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetTeam } from "../api";
import { AppRoute } from "../routes";
import { failed, formError, loading, writeForm } from "../views";

const DONE: Record<string, string> = {
  created: "Team created. Add its members below.",
  updated: "Team updated.",
  members: "Members updated.",
};

export const OrgTeamPage = Html.component({
  name: "OrgTeamPage",
  props: Schema.Struct({
    org: Schema.String,
    team: Schema.String,
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    team: {
      query: GetTeam,
      args: ({ props }) => ({ org: props.org, team: props.team }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`${props.team} · ${props.org}`)],
    view: (h) => {
      const { org, team: slug } = h.props;
      const here = AppRoute.OrgTeam.href({
        params: { org, team: slug },
        search: {},
      });
      const orgPage = AppRoute.OrgMembers.href({
        params: { org },
        search: {},
      });
      const base = `/settings/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      return h.section(
        h.h1(
          h.a.attr("href", orgPage).children(org),
          " · ",
          AsyncResult.isSuccess(h.queries.team)
            ? h.queries.team.value.name
            : slug,
        ),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        session === null
          ? h.p(
              h.a
                .attr("href", AppRoute.Login.href({ search: { next: here } }))
                .children("Sign in"),
              " to see this team.",
            )
          : AsyncResult.match(h.queries.team, {
              onInitial: () => loading(h, "team"),
              onFailure: (result) => failed(h, result, "team", here),
              onSuccess: ({ value: team }) => {
                // As the API: the organisation's admins, from an
                // admin-scoped session.
                const csrf =
                  team.mayManage && session.scope === "admin"
                    ? session.csrf
                    : null;
                return [
                  h.p(
                    h.code(`@${org}/${team.slug}`),
                    team.description === "" ? "" : ` · ${team.description}`,
                  ),
                  h.h2("Members"),
                  team.memberLogins.length === 0
                    ? h.p.class("muted").children("No members yet.")
                    : h.ul.class("list").children(
                        ...team.memberLogins.map((login) =>
                          h.li.key(login).children(
                            h.a
                              .attr(
                                "href",
                                AppRoute.Owner.href({
                                  params: { owner: login },
                                }),
                              )
                              .children(h.strong(login)),
                            csrf === null
                              ? null
                              : writeForm(
                                  h,
                                  `${base}/members/${encodeURIComponent(login)}/remove`,
                                  csrf,
                                  h.button
                                    .attrs({
                                      type: "submit",
                                      "aria-label": `Remove ${login} from the team`,
                                    })
                                    .children("Remove"),
                                ),
                          ),
                        ),
                      ),
                  ...(csrf === null
                    ? [
                        h.p
                          .class("muted")
                          .children(
                            "The organization's admins manage its teams, with a session started with an admin-scoped token.",
                          ),
                      ]
                    : [
                        writeForm(
                          h,
                          `${base}/members`,
                          csrf,
                          h.label
                            .attr("for", "team-member")
                            .children("Add a member of ", org),
                          h.input.attrs({
                            id: "team-member",
                            name: "login",
                            required: "",
                            autocomplete: "off",
                            placeholder: "login",
                          }),
                          h.button
                            .class("primary")
                            .attr("type", "submit")
                            .children("Add"),
                        ),
                        h.h2("Settings"),
                        writeForm(
                          h,
                          base,
                          csrf,
                          h.label.attr("for", "team-name").children("Name"),
                          h.input.attrs({
                            id: "team-name",
                            name: "name",
                            required: "",
                            maxlength: "80",
                            value: team.name,
                          }),
                          h.label
                            .attr("for", "team-description")
                            .children("Description"),
                          h.input.attrs({
                            id: "team-description",
                            name: "description",
                            maxlength: "280",
                            value: team.description,
                          }),
                          h.p
                            .class("muted")
                            .children(
                              "Its handle stays @",
                              org,
                              "/",
                              team.slug,
                              ", so CODEOWNERS files that name it keep working.",
                            ),
                          h.div
                            .class("form-actions")
                            .children(
                              h.button
                                .class("primary")
                                .attr("type", "submit")
                                .children("Save changes"),
                            ),
                        ),
                        h.h2("Delete this team"),
                        writeForm(
                          h,
                          `${base}/delete`,
                          csrf,
                          h.p
                            .class("muted")
                            .children(
                              "Its members lose the access it granted on every repository. They stay in the organization.",
                            ),
                          h.button
                            .class("danger")
                            .attr("type", "submit")
                            .children("Delete team"),
                        ),
                      ]),
                ];
              },
            }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, GetTeam.layer]));
