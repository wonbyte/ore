// A repository's deployment environments (src/ci/environments.ts): each
// with its rules and latest deployment, the deployment history with its
// waiting runs' Approve and Reject, and, for admins, the forms that set
// environments and their secrets up. Every form posts to src/api/forms.ts,
// and the API decides who may (a reviewer approves; an admin sets up).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetRepo,
  ListDeployments,
  ListEnvironments,
} from "../api";
import type { Deployment, Environment } from "../domain";
import { AppRoute } from "../routes";
import {
  ciNotSetUp,
  ciOff,
  failed,
  formError,
  loading,
  repoHeader,
  writeForm,
} from "../views";

const Props = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  error: Schema.optional(Schema.String),
  done: Schema.optional(Schema.String),
});

const DONE: Record<string, string> = {
  environment: "Environment saved.",
  removed: "Environment removed. Its deployments stay in the history.",
  secrets: "Environment secrets updated.",
  approved:
    "Approved. The run starts once every environment it waits for is approved.",
  rejected: "Rejected. The run will not start.",
};

// As the API's secret names (isValidSecretName) and environment names
// (CI_ENVIRONMENT_NAME).
const SECRET_NAME_PATTERN =
  "(?!ORE_)(?!(CI|HOME|PATH|PWD|SHELL|USER)$)[A-Z_][A-Z0-9_]{0,63}";
const ENVIRONMENT_PATTERN = "[A-Za-z0-9][A-Za-z0-9._\\-]{0,39}";
const MAX_SECRET_BYTES = 16 * 1024;

function shortRef(ref: string): string {
  return ref.replace(/^refs\/(heads|tags)\//, "");
}

function when(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

// The CI page's badge colours: a deployment's state as its run's status.
const BADGE: Record<string, string> = {
  approved: "waiting",
  started: "running",
  success: "passed",
  failure: "failed",
  rejected: "failed",
  error: "not_started",
};

function stateBadge<Msg>(h: Html.H<Msg>, state: string) {
  return h.span.class("badge", `ci-${BADGE[state] ?? state}`).children(state);
}

function rulesSummary(environment: Environment): string {
  const parts = [
    environment.refs.length === 0
      ? "any ref"
      : `from ${environment.refs.join(", ")}`,
    environment.reviewers.length === 0
      ? "no approval"
      : `approved by ${environment.reviewers.join(", ")}${
          environment.preventSelfReview ? " (not whoever started it)" : ""
        }`,
  ];
  return environment.configured ? parts.join(" · ") : "not set up: no rules";
}

export const EnvironmentsPage = Html.component({
  name: "EnvironmentsPage",
  props: Props,
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    environments: {
      query: ListEnvironments,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Environments · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      if (ciOff(h.queries.repo))
        return h.section(
          repoHeader(h, owner, name, "ci", h.queries.repo),
          ciNotSetUp(h),
        );
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const here = AppRoute.Environments.href({
        params: { owner, name },
        search: {},
      });
      const session =
        AsyncResult.isSuccess(h.queries.session) &&
        h.queries.session.value !== null &&
        h.queries.session.value.scope !== "read"
          ? h.queries.session.value
          : null;
      const admin =
        session !== null &&
        AsyncResult.isSuccess(h.queries.repo) &&
        h.queries.repo.value.yourRole === "admin";
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;

      const runLink = (deployment: Deployment) =>
        deployment.run === undefined
          ? null
          : [
              " · ",
              h.a
                .attr(
                  "href",
                  AppRoute.CiRun.href({
                    params: { owner, name, run: deployment.run },
                    search: {},
                  }),
                )
                .children("run"),
            ];

      // Who may decide (as the API: src/ci/environments.ts review): a
      // reviewer of the deployment's environment approves; a reviewer of
      // any environment of its run, or an admin, rejects.
      const reviewersOf = new Map(
        AsyncResult.isSuccess(h.queries.environments)
          ? h.queries.environments.value.environments.map(
              (environment) => [environment.name, environment] as const,
            )
          : [],
      );
      const login = session?.login.toLowerCase() ?? "";
      const reviews = (environment: string) =>
        reviewersOf.get(environment)?.reviewers.includes(login) === true;
      const pending = (deployment: Deployment) =>
        deployment.state === "waiting" || deployment.state === "approved";
      const mayApprove = (deployment: Deployment) =>
        pending(deployment) &&
        reviews(deployment.environment) &&
        !(
          reviewersOf.get(deployment.environment)?.preventSelfReview === true &&
          deployment.by.toLowerCase() === login
        );
      const mayReject = (
        deployment: Deployment,
        group: readonly Deployment[],
      ) =>
        pending(deployment) &&
        (admin || group.some((entry) => reviews(entry.environment)));

      const deploymentItem = (
        deployment: Deployment,
        all: readonly Deployment[],
      ) => {
        const group = all.filter((entry) => entry.group === deployment.group);
        // An approved one shows its button again only when its whole run
        // is approved and still did not start (its start failed).
        const stuck =
          deployment.state === "approved" &&
          group.every(
            (entry) =>
              entry.state === "approved" ||
              (entry.state === "waiting" &&
                (reviewersOf.get(entry.environment)?.reviewers.length ?? 0) ===
                  0),
          );
        const approve =
          session !== null &&
          (deployment.state === "waiting" || stuck) &&
          mayApprove(deployment);
        const reject = session !== null && mayReject(deployment, group);
        return h.li.key(deployment.id).children(
          stateBadge(h, deployment.state),
          " ",
          h.strong(deployment.environment),
          h.p
            .class("muted")
            .children(
              h.code(deployment.sha.slice(0, 7)),
              ` from ${shortRef(deployment.ref)} by ${deployment.by || "ore"} · `,
              h.time
                .attr("datetime", deployment.at)
                .children(when(deployment.at)),
              deployment.reviewedBy === undefined
                ? ""
                : ` · ${deployment.state === "rejected" ? "rejected" : "approved"} by ${deployment.reviewedBy}`,
              runLink(deployment),
            ),
          deployment.error === undefined
            ? null
            : h.p.class("muted").children(deployment.error),
          session !== null && (approve || reject)
            ? h.div.class("form-actions").children(
                approve
                  ? writeForm(
                      h,
                      `${base}/deployments/${deployment.id}/approve`,
                      session.csrf,
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children(
                          deployment.state === "approved"
                            ? "Start again"
                            : "Approve",
                        ),
                    )
                  : null,
                reject
                  ? writeForm(
                      h,
                      `${base}/deployments/${deployment.id}/reject`,
                      session.csrf,
                      h.button.attr("type", "submit").children("Reject"),
                    )
                  : null,
              )
            : null,
        );
      };

      const environmentItem = (environment: Environment) =>
        h.li
          .key(environment.name)
          .children(
            environment.latest === undefined
              ? h.span.class("badge").children("never deployed")
              : stateBadge(h, environment.latest.state),
            " ",
            h.strong(environment.name),
            h.p.class("muted").children(rulesSummary(environment)),
            environment.latest === undefined
              ? null
              : h.p
                  .class("muted")
                  .children(
                    "Latest: ",
                    h.code(environment.latest.sha.slice(0, 7)),
                    ` from ${shortRef(environment.latest.ref)} · `,
                    h.time
                      .attr("datetime", environment.latest.at)
                      .children(when(environment.latest.at)),
                    runLink(environment.latest),
                  ),
            admin && session !== null && environment.configured
              ? adminControls(environment, session.csrf)
              : null,
          );

      const adminControls = (environment: Environment, csrf: string) => {
        const path = `${base}/environments/${encodeURIComponent(environment.name)}`;
        return h.details.children(
          h.summary("Settings and secrets"),
          rulesForm(csrf, environment),
          h.h3("Secrets"),
          (environment.secrets ?? []).length === 0
            ? h.p
                .class("muted")
                .children(
                  "None: its steps get repository secrets of the names they ask for.",
                )
            : h.ul
                .class("list")
                .children(
                  ...(environment.secrets ?? []).map((secret) =>
                    h.li
                      .key(secret.name)
                      .children(
                        h.code(secret.name),
                        h.span
                          .class("muted")
                          .children(
                            ` · set by ${secret.updatedBy || "ore"} on ${secret.updatedAt.slice(0, 10)}`,
                          ),
                        writeForm(
                          h,
                          `${path}/secrets/${encodeURIComponent(secret.name)}/delete`,
                          csrf,
                          h.button.attr("type", "submit").children("Delete"),
                        ),
                      ),
                  ),
                ),
          writeForm(
            h,
            `${path}/secrets`,
            csrf,
            h.label
              .attr("for", `secret-name-${environment.name}`)
              .children("Name"),
            h.input.attrs({
              id: `secret-name-${environment.name}`,
              name: "name",
              required: "",
              pattern: SECRET_NAME_PATTERN,
              autocomplete: "off",
            }),
            h.label
              .attr("for", `secret-value-${environment.name}`)
              .children("Value"),
            h.textarea.attrs({
              id: `secret-value-${environment.name}`,
              name: "value",
              rows: "2",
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
          writeForm(
            h,
            `${path}/delete`,
            csrf,
            h.button
              .class("danger")
              .attr("type", "submit")
              .children(`Remove ${environment.name} and its secrets`),
          ),
        );
      };

      // Setting up a new environment, or changing one (its name fixed).
      const rulesForm = (csrf: string, environment?: Environment) => {
        const id = environment?.name ?? "new";
        return writeForm(
          h,
          `${base}/environments`,
          csrf,
          ...(environment === undefined
            ? [
                h.label.attr("for", "environment-name").children("Name"),
                h.input.attrs({
                  id: "environment-name",
                  name: "name",
                  required: "",
                  pattern: ENVIRONMENT_PATTERN,
                  placeholder: "production",
                  autocomplete: "off",
                }),
              ]
            : [
                h.input.attrs({
                  type: "hidden",
                  name: "name",
                  value: environment.name,
                }),
              ]),
          h.label.attr("for", `refs-${id}`).children("Deploys from"),
          h.input.attrs({
            id: `refs-${id}`,
            name: "refs",
            value: (environment?.refs ?? []).join(", "),
            placeholder: "main, release/*, tags/* (empty: any ref)",
            autocomplete: "off",
          }),
          h.label.attr("for", `reviewers-${id}`).children("Reviewers"),
          h.input.attrs({
            id: `reviewers-${id}`,
            name: "reviewers",
            value: (environment?.reviewers ?? []).join(", "),
            placeholder: "logins, up to six (empty: no approval)",
            autocomplete: "off",
          }),
          h.label.children(
            h.input.attrs({
              type: "checkbox",
              name: "preventSelfReview",
              value: "1",
              ...(environment?.preventSelfReview === true
                ? { checked: "" }
                : {}),
            }),
            " Whoever started a run may not approve it",
          ),
          h.button
            .class("primary")
            .attr("type", "submit")
            .children(
              environment === undefined ? "Add environment" : "Save rules",
            ),
        );
      };

      return h.section(
        repoHeader(h, owner, name, "ci", h.queries.repo),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        h.h2("Environments"),
        h.p
          .class("muted")
          .children(
            'A pipeline step deploys to an environment with "environment": "production". An environment can limit which refs deploy to it, hold runs until a reviewer approves them, and hold secrets its steps get in place of the repository\'s.',
          ),
        AsyncResult.match(h.queries.environments, {
          onInitial: () => loading(h, "environments"),
          onFailure: (result) => failed(h, result, "environments", here),
          onSuccess: ({ value }) =>
            value.environments.length === 0
              ? h.p.class("muted").children("No environments yet.")
              : h.ul
                  .class("list")
                  .children(...value.environments.map(environmentItem)),
        }),
        ...(admin && session !== null
          ? [h.h3("Add an environment"), rulesForm(session.csrf)]
          : []),
        h.h2("Deployments"),
        AsyncResult.match(h.queries.deployments, {
          onInitial: () => loading(h, "deployments"),
          onFailure: (result) => failed(h, result, "deployments", here),
          onSuccess: ({ value }) =>
            value.deployments.length === 0
              ? h.p.class("muted").children("No deployments yet.")
              : h.ul
                  .class("list")
                  .children(
                    ...value.deployments.map((deployment) =>
                      deploymentItem(deployment, value.deployments),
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
      ListEnvironments.layer,
      ListDeployments.layer,
    ]),
  );
