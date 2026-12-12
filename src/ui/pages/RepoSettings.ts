// A repository's settings, for its admins: description, visibility and
// default branch; collaborators; branch rules (one at a time in fields,
// or all with tag rules as the API's JSON, which the API validates).
// Every change is a form post (src/api/forms.ts) through the API's own
// handlers.

import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetRepo,
  RepoBranchRules,
  RepoCiSecrets,
  RepoDeployKeys,
  RepoSite,
  RepoHooks,
  RepoCollaborators,
  RepoTeams,
  RepoMirror,
} from "../api";
import { rulesDigest } from "../digest";
import type { BranchRule } from "../domain";
import { AppRoute } from "../routes";
import {
  ciOff,
  failed,
  formError,
  loading,
  repoHeader,
  RestoreText,
  writeForm,
} from "../views";

// The longest description the API takes (MAX_DESCRIPTION in
// src/api/handlers.ts).
const MAX_DESCRIPTION = 1000;

const DONE: Record<string, string> = {
  saved: "Settings saved.",
  collaborators: "Collaborators updated.",
  teams: "Team access updated.",
  rules: "Rules saved.",
  secrets: "Secrets updated.",
  "deploy-keys": "Deploy keys updated.",
  site: "Site updated.",
  mirror: "Mirror updated.",
  hooks: "Webhooks updated.",
  pinged: "Ping sent; its delivery shows below.",
  archived: "Archived. The repository is now read-only.",
  unarchived: "Unarchived. The repository takes writes again.",
  moved:
    "Moved. Links, clones and API calls by its earlier name keep working until another repository takes that name.",
};

// The events a webhook can ask for, as the API names them.
const HOOK_EVENTS = [
  ["push", "Pushes"],
  ["issues", "Issues"],
  ["pull_request", "Pull requests"],
  ["check", "Checks"],
] as const;

// The largest secret value the API takes (MAX_CI_SECRET_BYTES), in
// UTF-8 bytes; maxlength counts characters, so the page says so too.
const MAX_SECRET_BYTES = 16 * 1024;

// A secret name the API takes (isValidSecretName): capitals, digits and
// _, not a name the runner sets, not ORE_.
const SECRET_NAME_PATTERN =
  "(?!ORE_)(?!(CI|HOME|PATH|PWD|SHELL|USER)$)[A-Z_][A-Z0-9_]{0,63}";
const SECRET_NAME_TITLE =
  "Capital letters, digits and _; not CI, HOME, PATH, PWD, SHELL, USER or ORE_...";

const ROLES = ["read", "write", "admin"] as const;

// A branch rule in words: who may push and what a merge into it needs.
function ruleSummary(rule: BranchRule): string {
  const checks = [
    ...(rule.requireCiPass === true ? ["ore/ci"] : []),
    ...(rule.requiredChecks ?? []).filter(
      (check) => rule.requireCiPass !== true || check !== "ore/ci",
    ),
  ];
  const humans = rule.requiredApprovals?.humans ?? 0;
  const agents = rule.requiredApprovals?.agents ?? 0;
  const merge = [
    humans > 0 ? `${humans} human approval(s)` : null,
    agents > 0 ? `${agents} agent approval(s)` : null,
    checks.length > 0 ? `checks ${checks.join(", ")}` : null,
    rule.requireResolvedThreads === true ? "resolved threads" : null,
    rule.requireCodeOwnerReview === true ? "code owner approval" : null,
    rule.requireUpToDate === true ? "an up-to-date head" : null,
    rule.mergeQueue === true
      ? (rule.mergeQueueBatch ?? 1) > 1
        ? `the merge queue (batches of up to ${rule.mergeQueueBatch})`
        : "the merge queue"
      : null,
  ].filter((part) => part !== null);
  const pushers = rule.requiredRole === "admin" ? "Admins" : "Writers";
  return [
    rule.queueRole === "write" && rule.requiredRole === "admin"
      ? `${pushers} push, writers queue`
      : `${pushers} push`,
    rule.allowForcePush === true ? "force pushes allowed" : "no force pushes",
    rule.allowDelete === true ? "may be deleted" : "not deleted",
    merge.length > 0 ? `merging needs ${merge.join(", ")}` : null,
    (humans + agents > 0 || rule.requireCodeOwnerReview === true) &&
    rule.dismissStaleApprovals === false
      ? "approvals survive new commits"
      : null,
  ]
    .filter((part) => part !== null)
    .join("; ");
}

const RepoSettingsMessage = UiSchema.TaggedEnum({
  EditedRules: { value: Schema.String },
});

function parses(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

// The settings of an archived repository: only unarchiving and deleting,
// for its admins (`session` is null for anyone else).
function archivedSettings<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  archived: { readonly at: string; readonly by: string },
  session: { readonly csrf: string } | null,
): View.Content<Msg> {
  const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  if (session === null)
    return h.p
      .class("muted")
      .children(
        "Only an admin of this repository, signed in with an admin-scoped token, can unarchive it.",
      );
  return h.div
    .class("settings-sections")
    .children(
      h.h2("Archived"),
      writeForm(
        h,
        `${base}/settings/unarchive`,
        session.csrf,
        h.p
          .class("muted")
          .children(
            `Archived by ${archived.by} on ${archived.at.slice(0, 10)}. Every other setting is locked until it is unarchived.`,
          ),
        h.button.attr("type", "submit").class("primary").children("Unarchive"),
      ),
      h.h2("Delete this repository"),
      h.p(
        h.a
          .attr(
            "href",
            AppRoute.RepoDelete.href({ params: { owner, name }, search: {} }),
          )
          .children("Delete this repository…"),
      ),
    );
}

export const RepoSettingsPage = Html.component({
  name: "RepoSettingsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  // The rules being edited; null until the admin types, when the saved
  // rules show.
  model: Schema.NullOr(Schema.String),
  message: RepoSettingsMessage,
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
    teams: {
      query: RepoTeams,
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
    secrets: {
      query: RepoCiSecrets,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        queries.repo.value.yourRole === "admin" &&
        queries.repo.value.ci !== false
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    site: {
      query: RepoSite,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        queries.repo.value.yourRole === "admin"
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    deployKeys: {
      query: RepoDeployKeys,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        queries.repo.value.yourRole === "admin"
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    hooks: {
      query: RepoHooks,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        queries.repo.value.yourRole === "admin"
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    mirror: {
      query: RepoMirror,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        queries.repo.value.yourRole === "admin" &&
        queries.repo.value.ci !== false
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: {
      EditedRules: (_$, { value }) => value,
    },
    head: ({ props }) => [
      Head.title(`Settings · ${props.owner}/${props.name}`),
    ],
    view: (h, draft) => {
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
      // A user's repository has no teams: the section shows only for an
      // organisation's (or when asking failed, to say so).
      const teamsShown =
        AsyncResult.isFailure(h.queries.teams) ||
        (AsyncResult.isSuccess(h.queries.teams) && h.queries.teams.value.org);
      return h.section(
        repoHeader(h, owner, name, "settings", h.queries.repo),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        AsyncResult.match(h.queries.repo, {
          onInitial: () => loading(h, "repository"),
          onFailure: (result) => failed(h, result, "repository", here),
          onSuccess: ({ value: repo }) =>
            repo.archived !== undefined
              ? archivedSettings(
                  h,
                  owner,
                  name,
                  repo.archived,
                  repo.archivedRole === "admin" ? session : null,
                )
              : repo.yourRole !== "admin" || session === null
                ? h.p
                    .class("muted")
                    .children(
                      "Only an admin of this repository, signed in with an admin-scoped token, can change its settings.",
                    )
                : h.div.class("settings-sections").children(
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
                        .attr("for", "repo-topics")
                        .children("Topics (separated by spaces or commas)"),
                      h.input.attrs({
                        id: "repo-topics",
                        name: "topics",
                        value: (repo.topics ?? []).join(" "),
                        placeholder: "git cloudflare workers",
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
                      h.label
                        .attr("for", "repo-visibility")
                        .children("Visibility"),
                      h.select
                        .attrs({
                          id: "repo-visibility",
                          name: "visibility",
                        })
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
                      h.input.attrs({
                        type: "hidden",
                        name: "template",
                        value: "0",
                      }),
                      h.label.children(
                        h.input.attrs({
                          type: "checkbox",
                          name: "template",
                          value: "1",
                          ...(repo.template === true ? { checked: "" } : {}),
                        }),
                        " Template repository: anyone who can read it may create a new repository from its files",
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
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children("Add"),
                    ),
                    teamsShown ? h.h2("Teams") : null,
                    !teamsShown
                      ? null
                      : AsyncResult.match(h.queries.teams, {
                          onInitial: () => null,
                          onFailure: (result) =>
                            failed(h, result, "teams", here),
                          onSuccess: ({ value }) => {
                            const granted = new Set(
                              value.teams.map((team) => team.slug),
                            );
                            const grantable = value.available.filter(
                              (team) => !granted.has(team.slug),
                            );
                            const teamsPage = AppRoute.OrgMembers.href({
                              params: { org: owner },
                              search: {},
                            });
                            return h.div.children(
                              value.teams.length === 0
                                ? h.p
                                    .class("muted")
                                    .children(
                                      "No team has access of its own; members of ",
                                      owner,
                                      " have write access. A team's role overrides that for its members.",
                                    )
                                : h.ul.class("list").children(
                                    ...value.teams.map((team) =>
                                      h.li.key(team.slug).children(
                                        h.a
                                          .attr(
                                            "href",
                                            AppRoute.OrgTeam.href({
                                              params: {
                                                org: owner,
                                                team: team.slug,
                                              },
                                              search: {},
                                            }),
                                          )
                                          .children(h.strong(team.name)),
                                        " ",
                                        h.span
                                          .class("badge")
                                          .children(
                                            team.members === 1
                                              ? "1 member"
                                              : `${team.members} members`,
                                          ),
                                        value.mayGrant
                                          ? writeForm(
                                              h,
                                              `${base}/teams`,
                                              session.csrf,
                                              h.input.attrs({
                                                type: "hidden",
                                                name: "team",
                                                value: team.slug,
                                              }),
                                              roleSelect(
                                                team.role,
                                                `Role of ${team.name}`,
                                              ),
                                              h.button
                                                .attr("type", "submit")
                                                .children("Change role"),
                                            )
                                          : h.span
                                              .class("badge")
                                              .children(team.role),
                                        writeForm(
                                          h,
                                          `${base}/teams/${encodeURIComponent(team.slug)}/remove`,
                                          session.csrf,
                                          h.button
                                            .attrs({
                                              type: "submit",
                                              "aria-label": `Remove ${team.name}'s access`,
                                            })
                                            .children("Remove"),
                                        ),
                                      ),
                                    ),
                                  ),
                              !value.mayGrant
                                ? h.p
                                    .class("muted")
                                    .children(
                                      "Members of ",
                                      owner,
                                      " grant its teams access.",
                                    )
                                : grantable.length === 0
                                  ? h.p
                                      .class("muted")
                                      .children(
                                        value.available.length === 0
                                          ? "This organization has no teams yet: "
                                          : "Every team has access. ",
                                        h.a
                                          .attr("href", `${teamsPage}#teams`)
                                          .children("Manage its teams"),
                                        ".",
                                      )
                                  : writeForm(
                                      h,
                                      `${base}/teams`,
                                      session.csrf,
                                      h.label
                                        .attr("for", "repo-team")
                                        .children("Give a team access"),
                                      h.select
                                        .attrs({
                                          id: "repo-team",
                                          name: "team",
                                        })
                                        .children(
                                          ...grantable.map((team) =>
                                            h.option
                                              .key(team.slug)
                                              .attr("value", team.slug)
                                              .children(team.name),
                                          ),
                                        ),
                                      roleSelect("read", "Role"),
                                      h.button
                                        .class("primary")
                                        .attr("type", "submit")
                                        .children("Add"),
                                    ),
                            );
                          },
                        }),
                    h.h2("Branch and tag rules"),
                    AsyncResult.match(h.queries.rules, {
                      onInitial: () => null,
                      onFailure: () => null,
                      onSuccess: ({ value }) => {
                        const shown = rulesDigest(value);
                        const ruleForm = (rule: BranchRule | null) => {
                          // Field ids are unique per form: the new rule's,
                          // or a rule's by its place in the list.
                          const at =
                            rule === null
                              ? "new"
                              : String(value.rules.indexOf(rule));
                          const id = (field: string) => `rule-${at}-${field}`;
                          const box = (
                            field: string,
                            label: string,
                            on: boolean,
                          ) =>
                            h.label.children(
                              h.input.attrs({
                                type: "checkbox",
                                name: field,
                                ...(on ? { checked: "" } : {}),
                              }),
                              ` ${label}`,
                            );
                          const checks = [
                            ...(rule?.requireCiPass === true ? ["ore/ci"] : []),
                            ...(rule?.requiredChecks ?? []).filter(
                              (check) =>
                                rule?.requireCiPass !== true ||
                                check !== "ore/ci",
                            ),
                          ];
                          return writeForm(
                            h,
                            `${base}/branch-rules/rule`,
                            session.csrf,
                            h.input.attrs({
                              type: "hidden",
                              name: "shown",
                              value: shown,
                            }),
                            ...(rule === null
                              ? [
                                  h.label
                                    .attr("for", id("pattern"))
                                    .children("Branch pattern"),
                                  h.input.attrs({
                                    id: id("pattern"),
                                    name: "pattern",
                                    required: "",
                                    placeholder: "main, release/* or *",
                                  }),
                                ]
                              : [
                                  h.input.attrs({
                                    type: "hidden",
                                    name: "pattern",
                                    value: rule.pattern,
                                  }),
                                ]),
                            h.label
                              .attr("for", id("role"))
                              .children("Who may push"),
                            h.select
                              .attrs({ id: id("role"), name: "requiredRole" })
                              .children(
                                ...(["write", "admin"] as const).map((role) =>
                                  h.option
                                    .key(role)
                                    .attrs({
                                      value: role,
                                      ...((rule?.requiredRole ?? "write") ===
                                      role
                                        ? { selected: "" }
                                        : {}),
                                    })
                                    .children(
                                      role === "write" ? "Writers" : "Admins",
                                    ),
                                ),
                              ),
                            box(
                              "allowForcePush",
                              "Allow force pushes",
                              rule?.allowForcePush === true,
                            ),
                            box(
                              "allowDelete",
                              "Allow deleting the branch",
                              rule?.allowDelete === true,
                            ),
                            h.label
                              .attr("for", id("humans"))
                              .children("Human approvals to merge"),
                            h.input.attrs({
                              id: id("humans"),
                              name: "humans",
                              type: "number",
                              min: "0",
                              max: "10",
                              value: String(
                                rule?.requiredApprovals?.humans ?? 0,
                              ),
                            }),
                            h.label
                              .attr("for", id("agents"))
                              .children("Agent approvals to merge"),
                            h.input.attrs({
                              id: id("agents"),
                              name: "agents",
                              type: "number",
                              min: "0",
                              max: "10",
                              value: String(
                                rule?.requiredApprovals?.agents ?? 0,
                              ),
                            }),
                            h.label
                              .attr("for", id("checks"))
                              .children(
                                ciOff(h.queries.repo)
                                  ? "Checks that must pass to merge (login/name, separated by spaces or commas)"
                                  : "Checks that must pass to merge (ore/ci or login/name, separated by spaces or commas)",
                              ),
                            h.input.attrs({
                              id: id("checks"),
                              name: "requiredChecks",
                              value: checks.join(", "),
                            }),
                            box(
                              "requireResolvedThreads",
                              "Require every review thread resolved",
                              rule?.requireResolvedThreads === true,
                            ),
                            box(
                              "requireCodeOwnerReview",
                              "Require an approval from a code owner of each owned file (CODEOWNERS)",
                              rule?.requireCodeOwnerReview === true,
                            ),
                            box(
                              "requireUpToDate",
                              "Require the head branch to be up to date with this branch",
                              rule?.requireUpToDate === true,
                            ),
                            box(
                              "mergeQueue",
                              "Merge through a merge queue (each pull request is tested by CI on top of this branch before it lands)",
                              rule?.mergeQueue === true,
                            ),
                            box(
                              "queueRole",
                              "Let writers (agents too) queue pull requests; each lands only with a human approval from outside the queuer's party",
                              rule?.queueRole === "write",
                            ),
                            h.label
                              .attr("for", id("batch"))
                              .children(
                                "Pull requests the merge queue may test together (1 tests each alone)",
                              ),
                            h.input.attrs({
                              id: id("batch"),
                              name: "mergeQueueBatch",
                              type: "number",
                              min: "1",
                              max: "10",
                              value: String(rule?.mergeQueueBatch ?? 1),
                            }),
                            box(
                              "keepStaleApprovals",
                              "Keep approvals when new commits are pushed",
                              rule?.dismissStaleApprovals === false,
                            ),
                            h.button
                              .attr("type", "submit")
                              .class("primary")
                              .children(
                                rule === null ? "Add rule" : "Save rule",
                              ),
                          );
                        };
                        return h.div(
                          value.rules.length === 0
                            ? h.p
                                .class("muted")
                                .children(
                                  "No branch rules: writers may push to, force-push and delete any branch but the default.",
                                )
                            : h.ul.class("list").children(
                                value.rules.map((rule, index) =>
                                  h.li.key(String(index)).children(
                                    h.p(
                                      h.code(rule.pattern),
                                      h.span
                                        .class("muted")
                                        .children(` ${ruleSummary(rule)}`),
                                    ),
                                    h.details.children(
                                      h.summary("Change"),
                                      ruleForm(rule),
                                    ),
                                    writeForm(
                                      h,
                                      `${base}/branch-rules/remove`,
                                      session.csrf,
                                      h.input.attrs({
                                        type: "hidden",
                                        name: "shown",
                                        value: shown,
                                      }),
                                      h.input.attrs({
                                        type: "hidden",
                                        name: "pattern",
                                        value: rule.pattern,
                                      }),
                                      h.button
                                        .attr("type", "submit")
                                        .children("Remove"),
                                    ),
                                  ),
                                ),
                              ),
                          h.details
                            .class("new")
                            .children(
                              h.summary("New branch rule"),
                              h.p
                                .class("muted")
                                .children(
                                  "A pattern that already has a rule gets this one instead. Where several rules match a branch, the strictest of each wins; a branch no rule matches takes force pushes and deletes.",
                                ),
                              ruleForm(null),
                            ),
                        );
                      },
                    }),
                    h.h3("As JSON"),
                    h.p
                      .class("muted")
                      .children(
                        "The rules as JSON, as the API takes them (see the branch rules in ore's API reference), such as ",
                        h.code(
                          '{"rules": [{"pattern": "main", "requiredRole": "write"}]}',
                        ),
                        "; tagRules is optional. Saving replaces them all.",
                      ),
                    AsyncResult.match(h.queries.rules, {
                      onInitial: () => loading(h, "rules"),
                      onFailure: (result) => failed(h, result, "rules", here),
                      onSuccess: ({ value }) => {
                        const text = draft ?? JSON.stringify(value, null, 2);
                        const valid = parses(text);
                        return writeForm(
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
                            .value(text)
                            .onMount(
                              RestoreText({ text }).pipe(
                                Mount.map(() => Component.noop),
                              ),
                            )
                            .on("input", ({ value: edited }) =>
                              RepoSettingsMessage.EditedRules({
                                value: edited,
                              }),
                            ),
                          // Checked as it is typed, so a stray comma is
                          // caught before the save would lose the edit.
                          ...(valid
                            ? []
                            : [
                                h.p
                                  .attr("role", "alert")
                                  .class("error")
                                  .children("This is not a JSON object yet."),
                              ]),
                          h.button
                            .attrs({
                              type: "submit",
                              ...(valid ? {} : { disabled: "" }),
                            })
                            .children("Save rules"),
                        );
                      },
                    }),
                    ciOff(h.queries.repo)
                      ? h.p
                          .class("muted", "ci-off")
                          .attr("role", "note")
                          .children(
                            "CI is not set up on this install, so it keeps no CI secrets and no push mirror.",
                          )
                      : [
                          h.h2("CI secrets"),
                          h.p
                            .class("muted")
                            .children(
                              `Values steps name in their secrets list receive, up to ${MAX_SECRET_BYTES / 1024} KiB of UTF-8 each. A value is sealed when saved and never shown again; saving a name that exists replaces its value. ${SECRET_NAME_TITLE}`,
                            ),
                          AsyncResult.match(h.queries.secrets, {
                            onInitial: () => loading(h, "secrets"),
                            onFailure: (result) =>
                              failed(h, result, "secrets", here),
                            onSuccess: ({ value }) =>
                              value.secrets.length === 0
                                ? h.p.class("muted").children("No secrets.")
                                : h.ul
                                    .class("list")
                                    .children(
                                      value.secrets.map((secret) =>
                                        h.li
                                          .key(secret.name)
                                          .children(
                                            h.code(secret.name),
                                            AsyncResult.isSuccess(
                                              h.queries.mirror,
                                            ) &&
                                              h.queries.mirror.value
                                                .tokenSecret === secret.name
                                              ? [
                                                  " ",
                                                  h.span
                                                    .class("badge")
                                                    .children("mirror token"),
                                                ]
                                              : null,
                                            h.span
                                              .class("muted")
                                              .children(
                                                ` · set by ${secret.updatedBy || "ore"} on ${secret.updatedAt.slice(0, 10)}`,
                                              ),
                                            writeForm(
                                              h,
                                              `${base}/secrets/${encodeURIComponent(secret.name)}/delete`,
                                              session.csrf,
                                              h.button
                                                .attr("type", "submit")
                                                .children("Delete"),
                                            ),
                                          ),
                                      ),
                                    ),
                          }),
                          writeForm(
                            h,
                            `${base}/secrets`,
                            session.csrf,
                            h.label.attr("for", "secret-name").children("Name"),
                            h.input.attrs({
                              id: "secret-name",
                              name: "name",
                              required: "",
                              pattern: SECRET_NAME_PATTERN,
                              title: SECRET_NAME_TITLE,
                              autocomplete: "off",
                            }),
                            h.label
                              .attr("for", "secret-value")
                              .children("Value"),
                            h.textarea.attrs({
                              id: "secret-value",
                              name: "value",
                              rows: "3",
                              required: "",
                              maxlength: String(MAX_SECRET_BYTES),
                              autocomplete: "off",
                              spellcheck: "false",
                            }),
                            h.button
                              .class("primary")
                              .attr("type", "submit")
                              .children("Save secret"),
                          ),
                        ],
                    h.h2("Deploy keys"),
                    h.p
                      .class("muted")
                      .children(
                        "SSH keys for a server or a CI box: each fetches this repository over SSH, and pushes to it if allowed, and reaches nothing else. A key acts for the admin who added it, never with more than they have here, and stops if they leave or revoke their tokens. Adding one takes a session from an admin-scoped token.",
                      ),
                    AsyncResult.match(h.queries.deployKeys, {
                      onInitial: () => loading(h, "deploy keys"),
                      onFailure: (result) =>
                        failed(h, result, "deploy keys", here),
                      onSuccess: ({ value }) =>
                        value.keys.length === 0
                          ? h.p.class("muted").children("No deploy keys.")
                          : h.ul.class("list").children(
                              value.keys.map((key) =>
                                h.li.key(key.id).children(
                                  h.p(
                                    h.strong(key.title),
                                    " ",
                                    h.span
                                      .class("badge")
                                      .children(
                                        key.write
                                          ? "read and write"
                                          : "read only",
                                      ),
                                    key.live
                                      ? null
                                      : [
                                          " ",
                                          h.span
                                            .class("badge", "state-closed")
                                            .children("inactive"),
                                        ],
                                  ),
                                  h.p(h.code(key.fingerprint)),
                                  h.p
                                    .class("muted")
                                    .children(
                                      `Added by ${key.addedBy} on ${key.createdAt.slice(0, 10)}`,
                                      key.live
                                        ? ""
                                        : `. It lets no one in: ${key.addedBy} has no access here any more, was suspended or revoked their tokens. Delete it, then add it again to use it.`,
                                    ),
                                  writeForm(
                                    h,
                                    `${base}/keys/${encodeURIComponent(key.id)}/delete`,
                                    session.csrf,
                                    h.button
                                      .attrs({
                                        type: "submit",
                                        "aria-label": `Delete deploy key ${key.title}`,
                                      })
                                      .children("Delete"),
                                  ),
                                ),
                              ),
                            ),
                    }),
                    h.details.children(
                      h.summary("Add a deploy key…"),
                      writeForm(
                        h,
                        `${base}/keys`,
                        session.csrf,
                        h.label.attr("for", "deploy-title").children("Title"),
                        h.input.attrs({
                          id: "deploy-title",
                          name: "title",
                          maxlength: "100",
                          autocomplete: "off",
                          placeholder: "Production web server",
                        }),
                        h.label.attr("for", "deploy-key").children("Key"),
                        h.textarea.attrs({
                          id: "deploy-key",
                          name: "key",
                          rows: "3",
                          required: "",
                          autocomplete: "off",
                          spellcheck: "false",
                          placeholder: "ssh-ed25519 AAAA… deploy@server",
                          "aria-describedby": "deploy-key-hint",
                        }),
                        h.p
                          .id("deploy-key-hint")
                          .class("muted")
                          .children(
                            "One line of the key's .pub file. Make a key for this repository alone: one already in use, as anyone's key or another deploy key, is refused.",
                          ),
                        h.label
                          .class("check")
                          .children(
                            h.input.attrs({ type: "checkbox", name: "write" }),
                            " Allow pushes",
                          ),
                        h.button
                          .class("primary")
                          .attr("type", "submit")
                          .children("Add deploy key"),
                      ),
                    ),
                    h.h2("Site"),
                    AsyncResult.match(h.queries.site, {
                      onInitial: () => loading(h, "site"),
                      onFailure: (result) => failed(h, result, "site", here),
                      onSuccess: ({ value }) =>
                        value.url === null
                          ? h.p
                              .class("muted")
                              .children(
                                "Sites are not available for this owner: its name must be one DNS label (letters, digits and -) that the domain does not keep for itself.",
                              )
                          : [
                              h.p
                                .class("muted")
                                .children(
                                  "Serve a folder of a branch as a static website, as the branch holds it now: index.html for a directory, the folder's 404.html for a missing page. Only a public repository's site is served.",
                                ),
                              value.site === null
                                ? null
                                : h.div(
                                    h.p(
                                      value.site.live
                                        ? h.a
                                            .attr("href", value.url)
                                            .children(value.url)
                                        : h.code(value.url),
                                      h.span
                                        .class("muted")
                                        .children(
                                          ` · from ${value.site.branch}${value.site.dir === "" ? "" : `, /${value.site.dir}`} · set by ${value.site.by} on ${value.site.at.slice(0, 10)}`,
                                        ),
                                      value.site.live
                                        ? null
                                        : [
                                            " ",
                                            h.span
                                              .class("badge", "state-closed")
                                              .children("not served"),
                                          ],
                                    ),
                                    value.site.live
                                      ? null
                                      : h.p
                                          .class("muted")
                                          .children(
                                            "The repository is private: its site is served again once it is public.",
                                          ),
                                    writeForm(
                                      h,
                                      `${base}/site/remove`,
                                      session.csrf,
                                      h.button
                                        .attr("type", "submit")
                                        .children("Take the site down"),
                                    ),
                                  ),
                              writeForm(
                                h,
                                `${base}/site`,
                                session.csrf,
                                h.label
                                  .attr("for", "site-branch")
                                  .children("Branch"),
                                h.input.attrs({
                                  id: "site-branch",
                                  name: "branch",
                                  required: "",
                                  autocomplete: "off",
                                  spellcheck: "false",
                                  value:
                                    value.site?.branch ??
                                    (AsyncResult.isSuccess(h.queries.repo)
                                      ? h.queries.repo.value.defaultBranch
                                      : ""),
                                }),
                                h.label
                                  .attr("for", "site-dir")
                                  .children("Folder"),
                                h.select
                                  .attrs({ id: "site-dir", name: "dir" })
                                  .children(
                                    h.option
                                      .attrs({
                                        value: "",
                                        ...(value.site?.dir === "docs"
                                          ? {}
                                          : { selected: "" }),
                                      })
                                      .children("/ (the root)"),
                                    h.option
                                      .attrs({
                                        value: "docs",
                                        ...(value.site?.dir === "docs"
                                          ? { selected: "" }
                                          : {}),
                                      })
                                      .children("/docs"),
                                  ),
                                h.button
                                  .class("primary")
                                  .attr("type", "submit")
                                  .children(
                                    value.site === null
                                      ? "Publish site"
                                      : "Save site",
                                  ),
                              ),
                            ],
                    }),
                    h.h2("Issues from GitHub"),
                    h.p.children(
                      h.a
                        .attr(
                          "href",
                          AppRoute.GithubImport.href({
                            params: { owner, name },
                            search: {},
                          }),
                        )
                        .children(
                          "Import issues and pull requests from GitHub",
                        ),
                      h.span
                        .class("muted")
                        .children(
                          ", with their labels, milestones and comments.",
                        ),
                    ),
                    ciOff(h.queries.repo)
                      ? null
                      : [
                          h.h2("Mirror"),
                          h.p
                            .class("muted")
                            .children(
                              "Copy every push to an https git remote, with a token from one of the secrets above.",
                            ),
                          AsyncResult.match(h.queries.mirror, {
                            onInitial: () => loading(h, "mirror"),
                            onFailure: (result) =>
                              Option.getOrUndefined(AsyncResult.error(result))
                                ?.status === 404
                                ? h.p.class("muted").children("No mirror.")
                                : failed(h, result, "mirror", here),
                            onSuccess: ({ value }) =>
                              h.div(
                                h.p(
                                  h.code(value.url),
                                  h.span
                                    .class("muted")
                                    .children(
                                      ` · token in ${value.tokenSecret} · set by ${value.updatedBy || "ore"} on ${value.updatedAt.slice(0, 10)}`,
                                    ),
                                ),
                                writeForm(
                                  h,
                                  `${base}/mirror/remove`,
                                  session.csrf,
                                  h.button
                                    .attr("type", "submit")
                                    .children("Remove mirror"),
                                ),
                              ),
                          }),
                          writeForm(
                            h,
                            `${base}/mirror`,
                            session.csrf,
                            h.label
                              .attr("for", "mirror-url")
                              .children("Remote URL"),
                            h.input.attrs({
                              id: "mirror-url",
                              name: "url",
                              type: "url",
                              required: "",
                              placeholder: "https://github.com/owner/name.git",
                            }),
                            h.label
                              .attr("for", "mirror-secret")
                              .children("Token secret"),
                            h.input.attrs({
                              id: "mirror-secret",
                              name: "tokenSecret",
                              required: "",
                              pattern: SECRET_NAME_PATTERN,
                              title: SECRET_NAME_TITLE,
                              autocomplete: "off",
                            }),
                            h.button
                              .class("primary")
                              .attr("type", "submit")
                              .children("Save mirror"),
                          ),
                        ],
                    h.h2("Webhooks"),
                    h.p
                      .class("muted")
                      .children(
                        "POST each event as JSON to an https URL. With a secret, a delivery carries X-Ore-Signature-256, the HMAC-SHA-256 of its body. A failed delivery is not retried.",
                      ),
                    AsyncResult.match(h.queries.hooks, {
                      onInitial: () => loading(h, "webhooks"),
                      onFailure: (result) =>
                        failed(h, result, "webhooks", here),
                      onSuccess: ({ value }) =>
                        value.hooks.length === 0
                          ? h.p.class("muted").children("No webhooks.")
                          : h.ul.class("list").children(
                              value.hooks.map((hook) => {
                                const at = `${base}/hooks/${hook.id}`;
                                const last = hook.lastDelivery;
                                return h.li
                                  .key(hook.id)
                                  .children(
                                    h.code(hook.url),
                                    hook.active
                                      ? null
                                      : [
                                          " ",
                                          h.span
                                            .class("badge")
                                            .children("disabled"),
                                        ],
                                    h.p
                                      .class("muted")
                                      .children(
                                        `${hook.events.join(", ")}${hook.hasSecret ? " · signed" : ""} · `,
                                        last === null
                                          ? "no deliveries yet"
                                          : `last delivery (${last.event}) ${last.ok ? "succeeded" : `failed: ${last.error ?? "error"}`} on ${last.at.slice(0, 16).replace("T", " ")} UTC`,
                                      ),
                                    h.div
                                      .class("actions")
                                      .children(
                                        writeForm(
                                          h,
                                          `${at}/ping`,
                                          session.csrf,
                                          h.button
                                            .attr("type", "submit")
                                            .children("Ping"),
                                        ),
                                        writeForm(
                                          h,
                                          `${at}/${hook.active ? "disable" : "enable"}`,
                                          session.csrf,
                                          h.button
                                            .attr("type", "submit")
                                            .children(
                                              hook.active
                                                ? "Disable"
                                                : "Enable",
                                            ),
                                        ),
                                        writeForm(
                                          h,
                                          `${at}/delete`,
                                          session.csrf,
                                          h.button
                                            .attr("type", "submit")
                                            .children("Delete"),
                                        ),
                                      ),
                                  );
                              }),
                            ),
                    }),
                    writeForm(
                      h,
                      `${base}/hooks`,
                      session.csrf,
                      h.label.attr("for", "hook-url").children("Payload URL"),
                      h.input.attrs({
                        id: "hook-url",
                        name: "url",
                        type: "url",
                        required: "",
                        placeholder: "https://example.com/ore-hook",
                      }),
                      h.label
                        .attr("for", "hook-secret")
                        .children("Secret (optional)"),
                      h.input.attrs({
                        id: "hook-secret",
                        name: "secret",
                        type: "password",
                        maxlength: "256",
                        autocomplete: "off",
                      }),
                      h.fieldset.children(
                        h.legend("Events"),
                        ...HOOK_EVENTS.map(([event, label]) =>
                          h.label.key(event).children(
                            h.input.attrs({
                              type: "checkbox",
                              name: "events",
                              value: event,
                              checked: "",
                            }),
                            ` ${label}`,
                          ),
                        ),
                      ),
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children("Add webhook"),
                    ),
                    h.h2("Rename"),
                    writeForm(
                      h,
                      `${base}/rename`,
                      session.csrf,
                      h.label.attr("for", "repo-rename").children("New name"),
                      h.input.attrs({
                        id: "repo-rename",
                        name: "name",
                        value: name,
                        required: "",
                        maxlength: "100",
                      }),
                      h.button.attr("type", "submit").children("Rename"),
                    ),
                    h.h2("Transfer"),
                    h.p
                      .class("muted")
                      .children(
                        "Move it to your own account or an organisation you administer. Its issues, pull requests, collaborators, rules, CI, webhooks and releases go with it.",
                      ),
                    writeForm(
                      h,
                      `${base}/transfer`,
                      session.csrf,
                      h.label
                        .attr("for", "repo-transfer-owner")
                        .children("New owner"),
                      h.input.attrs({
                        id: "repo-transfer-owner",
                        name: "owner",
                        required: "",
                        maxlength: "100",
                      }),
                      h.label
                        .attr("for", "repo-transfer-name")
                        .children("New name (optional)"),
                      h.input.attrs({
                        id: "repo-transfer-name",
                        name: "name",
                        placeholder: name,
                        maxlength: "100",
                      }),
                      h.button
                        .attr("type", "submit")
                        .class("danger")
                        .children("Transfer"),
                    ),
                    h.h2("Archive this repository"),
                    writeForm(
                      h,
                      `${base}/settings/archive`,
                      session.csrf,
                      h.p
                        .class("muted")
                        .children(
                          "Archiving makes it read-only for everyone: no pushes, issues, pull requests, comments, releases or settings changes. It stays readable, cloneable and forkable, and an admin can unarchive it.",
                        ),
                      h.button
                        .attr("type", "submit")
                        .class("danger")
                        .children("Archive"),
                    ),
                    h.h2("Delete this repository"),
                    h.p
                      .class("muted")
                      .children(
                        "This deletes its git data, issues, pull requests, CI history, secrets and large files for good. It cannot be undone.",
                      ),
                    h.p(
                      h.a
                        .attr(
                          "href",
                          AppRoute.RepoDelete.href({
                            params: { owner, name },
                            search: {},
                          }),
                        )
                        .children("Delete this repository…"),
                    ),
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
      RepoTeams.layer,
      RepoBranchRules.layer,
      RepoCiSecrets.layer,
      RepoDeployKeys.layer,
      RepoSite.layer,
      RepoHooks.layer,
      RepoMirror.layer,
    ]),
  );

// Deleting a repository, on a page of its own that reads nothing of the
// repository: one whose deletion did not finish is hidden everywhere
// else, and the form here finishes it. The API decides who may.
export const RepoDeletePage = Html.component({
  name: "RepoDeletePage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    error: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Delete ${props.owner}/${props.name}`)],
    view: (h) => {
      const { owner, name } = h.props;
      const full = `${owner}/${name}`;
      const here = AppRoute.RepoDelete.href({
        params: { owner, name },
        search: {},
      });
      return h.section(
        h.p(
          h.a
            .attr(
              "href",
              AppRoute.RepoSettings.href({
                params: { owner, name },
                search: {},
              }),
            )
            .children(`${full} settings`),
        ),
        h.h2(`Delete ${full}`),
        formError(h, h.props.error),
        AsyncResult.match(h.queries.session, {
          onInitial: () => loading(h, "session"),
          onFailure: (result) => failed(h, result, "session", here),
          onSuccess: ({ value: session }) =>
            session === null
              ? h.p(
                  h.a
                    .attr(
                      "href",
                      AppRoute.Login.href({ search: { next: here } }),
                    )
                    .children("Sign in"),
                  " to delete this repository.",
                )
              : [
                  h.p(
                    "This deletes its git data, issues, pull requests, CI history, secrets and large files for good. It cannot be undone. Only its admins can, with a session from an admin-scoped token.",
                  ),
                  writeForm(
                    h,
                    `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/delete`,
                    session.csrf,
                    h.label
                      .attr("for", "delete-confirm")
                      .children(`Type ${full} to confirm`),
                    h.input.attrs({
                      id: "delete-confirm",
                      name: "confirm",
                      required: "",
                      autocomplete: "off",
                      spellcheck: "false",
                    }),
                    h.button
                      .attrs({ type: "submit", class: "danger" })
                      .children("Delete repository"),
                  ),
                ],
        }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer]));
