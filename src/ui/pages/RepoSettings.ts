// A repository's settings, for its admins: description, visibility and
// default branch; collaborators; branch and tag rules (edited as the
// API's JSON, which the API validates). Every change is a form post
// (src/api/forms.ts) through the API's own handlers.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetRepo,
  RepoBranchRules,
  RepoCollaborators,
} from "../api";
import { AppRoute } from "../routes";
import { failed, formError, loading, repoHeader, writeForm } from "../views";

// The longest description the API takes (MAX_DESCRIPTION in
// src/api/handlers.ts).
const MAX_DESCRIPTION = 1000;

const DONE: Record<string, string> = {
  saved: "Settings saved.",
  collaborators: "Collaborators updated.",
  rules: "Rules saved.",
};

const ROLES = ["read", "write", "admin"] as const;

export const RepoSettingsPage = Html.component({
  name: "RepoSettingsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    // Admins only, as in the API.
    collaborators: {
      query: RepoCollaborators,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        queries.repo.value.yourRole === "admin"
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    rules: {
      query: RepoBranchRules,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        queries.repo.value.yourRole === "admin"
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Settings · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.RepoSettings.href({
        params: { owner, name },
        search: {},
      });
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      const roleSelect = (selected: string, label: string) =>
        h.select.attrs({ name: "role", "aria-label": label }).children(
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
        repoHeader(h, owner, name, "settings", true),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        AsyncResult.match(h.queries.repo, {
          onInitial: () => loading(h, "repository"),
          onFailure: (result) => failed(h, result, "repository", here),
          onSuccess: ({ value: repo }) =>
            repo.yourRole !== "admin" || session === null
              ? h.p
                  .class("muted")
                  .children(
                    "Only an admin of this repository, signed in with an admin-scoped token, can change its settings.",
                  )
              : h.div(
                  h.h2("General"),
                  writeForm(
                    h,
                    `${base}/settings`,
                    session.csrf,
                    h.label
                      .attr("for", "repo-description")
                      .children("Description"),
                    h.input.attrs({
                      id: "repo-description",
                      name: "description",
                      value: repo.description,
                      maxlength: String(MAX_DESCRIPTION),
                    }),
                    h.label
                      .attr("for", "repo-default-branch")
                      .children("Default branch"),
                    h.input.attrs({
                      id: "repo-default-branch",
                      name: "defaultBranch",
                      value: repo.defaultBranch,
                      required: "",
                    }),
                    h.select
                      .attrs({ name: "visibility", "aria-label": "Visibility" })
                      .children(
                        ...(["private", "public"] as const).map((v) =>
                          h.option
                            .key(v)
                            .attrs({
                              value: v,
                              ...(v === repo.visibility
                                ? { selected: "" }
                                : {}),
                            })
                            .children(v),
                        ),
                      ),
                    h.button.attr("type", "submit").children("Save"),
                  ),
                  h.h2("Collaborators"),
                  AsyncResult.match(h.queries.collaborators, {
                    onInitial: () => loading(h, "collaborators"),
                    onFailure: (result) =>
                      failed(h, result, "collaborators", here),
                    onSuccess: ({ value }) =>
                      value.collaborators.length === 0
                        ? h.p.class("muted").children("No collaborators.")
                        : h.ul.class("list").children(
                            value.collaborators.map((c) =>
                              h.li.key(c.login).children(
                                h.strong(c.login),
                                writeForm(
                                  h,
                                  `${base}/collaborators`,
                                  session.csrf,
                                  h.input.attrs({
                                    type: "hidden",
                                    name: "login",
                                    value: c.login,
                                  }),
                                  roleSelect(c.role, `Role of ${c.login}`),
                                  h.button
                                    .attr("type", "submit")
                                    .children("Change role"),
                                ),
                                writeForm(
                                  h,
                                  `${base}/collaborators/${encodeURIComponent(c.login)}/remove`,
                                  session.csrf,
                                  h.button
                                    .attr("type", "submit")
                                    .children("Remove"),
                                ),
                              ),
                            ),
                          ),
                  }),
                  writeForm(
                    h,
                    `${base}/collaborators`,
                    session.csrf,
                    h.label
                      .attr("for", "collaborator-login")
                      .children("Add a collaborator (login)"),
                    h.input.attrs({
                      id: "collaborator-login",
                      name: "login",
                      required: "",
                    }),
                    roleSelect("read", "Role"),
                    h.button.attr("type", "submit").children("Add"),
                  ),
                  h.h2("Branch and tag rules"),
                  h.p
                    .class("muted")
                    .children(
                      "The rules as the API takes them (see the README's branch rules): ",
                      h.code("{ rules: [...], tagRules?: [...] }"),
                      ". Saving replaces them all.",
                    ),
                  AsyncResult.match(h.queries.rules, {
                    onInitial: () => loading(h, "rules"),
                    onFailure: (result) => failed(h, result, "rules", here),
                    onSuccess: ({ value }) =>
                      writeForm(
                        h,
                        `${base}/branch-rules`,
                        session.csrf,
                        h.label
                          .attr("for", "branch-rules")
                          .children("Rules (JSON)"),
                        h.textarea
                          .attrs({
                            id: "branch-rules",
                            name: "rules",
                            rows: "12",
                            spellcheck: "false",
                          })
                          .value(JSON.stringify(value, null, 2)),
                        h.button.attr("type", "submit").children("Save rules"),
                      ),
                  }),
                ),
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      RepoCollaborators.layer,
      RepoBranchRules.layer,
    ]),
  );
