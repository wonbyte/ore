// A repository's CI: its recent runs, and one run with its steps. Writers
// start a run at a branch's or tag's tip and re-run a finished run (form
// posts, src/api/forms.ts). A step's log is the API's download: output of
// the repository's own commands, never rendered on ore's pages.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetCiInputs,
  GetCiRun,
  GetRepo,
  ListBranches,
  ListCiRuns,
  ListTags,
} from "../api";
import type { CiInputs, CiRun } from "../domain";
import { AppRoute } from "../routes";
import { failed, formError, loading, repoHeader, writeForm } from "../views";
import { size } from "./Releases";

const Props = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  error: Schema.optional(Schema.String),
});

// A ref as people say it: main, v1.0.
function shortRef(ref: string): string {
  return ref.replace(/^refs\/(heads|tags)\//, "");
}

function when(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function statusBadge<Msg>(h: Html.H<Msg>, status: string) {
  return h.span.class("badge", `ci-${status}`).children(status);
}

// Who may start and re-run: as the API, writers with a token that writes
// (the repository's yourRole is already the token's effective role).
function canWrite(
  session: AsyncResult.AsyncResult<{ readonly scope: string } | null, unknown>,
  repo: AsyncResult.AsyncResult<
    { readonly yourRole?: string | undefined },
    unknown
  >,
): boolean {
  return (
    AsyncResult.isSuccess(session) &&
    session.value !== null &&
    session.value.scope !== "read" &&
    AsyncResult.isSuccess(repo) &&
    (repo.value.yourRole === "write" || repo.value.yourRole === "admin")
  );
}

function runSummary<Msg>(h: Html.H<Msg>, run: CiRun) {
  return [
    h.code(run.sha.slice(0, 7)),
    ` on ${shortRef(run.ref)} · ${run.trigger} by ${run.by || "ore"}${
      run.inputs === undefined
        ? ""
        : ` with ${Object.entries(run.inputs)
            .map(([name, value]) => `${name}=${value}`)
            .join(", ")}`
    } · `,
    h.time.attr("datetime", run.at).children(when(run.at)),
  ];
}

// One input of the run form: a choice among its options, or text that
// starts as its default. Beside it, the default it started from: only a
// field the user changed is sent (src/api/forms.ts), so an untouched form
// runs with the defaults of whichever ref is picked, and a text field
// cleared on purpose sends "".
function inputField<Msg>(h: Html.H<Msg>, input: CiInputs["inputs"][number]) {
  const label = input.description === "" ? input.name : input.description;
  const field =
    input.options === undefined
      ? h.input.attrs({
          name: `input.${input.name}`,
          "aria-label": label,
          placeholder: input.name,
          value: input.default,
          maxlength: "100",
        })
      : h.select
          .attrs({ name: `input.${input.name}`, "aria-label": label })
          .children(
            ...input.options.map((option) =>
              h.option
                .key(option)
                .attrs({
                  value: option,
                  ...(option === input.default ? { selected: "" } : {}),
                })
                .children(`${input.name}: ${option}`),
            ),
          );
  const started = h.input.attrs({
    type: "hidden",
    name: `default.${input.name}`,
    value: input.default,
  });
  return h.span
    .key(`input-${input.name}`)
    .attr("title", label)
    .children(field, started);
}

export const CiRunsPage = Html.component({
  name: "CiRunsPage",
  props: Props,
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    runs: {
      query: ListCiRuns,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    // Writers only: the refs a run can start at.
    branches: {
      query: ListBranches,
      args: ({ props, queries }) =>
        canWrite(queries.session, queries.repo)
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    tags: {
      query: ListTags,
      args: ({ props, queries }) =>
        canWrite(queries.session, queries.repo)
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    // The default branch's pipeline's inputs, as fields of the run form.
    inputs: {
      query: GetCiInputs,
      args: ({ props, queries }) =>
        canWrite(queries.session, queries.repo)
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`CI · ${props.owner}/${props.name}`)],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.CiRuns.href({
        params: { owner, name },
        search: {},
      });
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      return h.section(
        repoHeader(h, owner, name, "ci", h.queries.repo),
        formError(h, h.props.error),
        h.p.children(
          h.a
            .attr(
              "href",
              AppRoute.Environments.href({
                params: { owner, name },
                search: {},
              }),
            )
            .children("Environments and deployments"),
        ),
        session === null || !canWrite(h.queries.session, h.queries.repo)
          ? null
          : AsyncResult.match(h.queries.branches, {
              onInitial: () => null,
              onFailure: () => null,
              onSuccess: ({ value }) =>
                value.branches.length === 0
                  ? null
                  : writeForm(
                      h,
                      `${base}/ci`,
                      session.csrf,
                      h.select
                        .attrs({ name: "ref", "aria-label": "Branch or tag" })
                        .children(
                          h.optgroup
                            .key("branches")
                            .attr("label", "Branches")
                            .children(
                              ...value.branches.map((branch) =>
                                h.option
                                  .key(branch.name)
                                  .attrs({
                                    value: branch.name,
                                    ...(branch.default ? { selected: "" } : {}),
                                  })
                                  .children(branch.name),
                              ),
                            ),
                          AsyncResult.isSuccess(h.queries.tags) &&
                            h.queries.tags.value.tags.length > 0
                            ? h.optgroup
                                .key("tags")
                                .attr("label", "Tags")
                                .children(
                                  ...h.queries.tags.value.tags.map((tag) =>
                                    h.option
                                      .key(tag.name)
                                      .attr("value", tag.name)
                                      .children(tag.name),
                                  ),
                                )
                            : null,
                        ),
                      ...(AsyncResult.isSuccess(h.queries.inputs)
                        ? h.queries.inputs.value.inputs.map((input) =>
                            inputField(h, input),
                          )
                        : []),
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children("Run CI"),
                    ),
            }),
        AsyncResult.match(h.queries.runs, {
          onInitial: () => loading(h, "runs"),
          onFailure: (result) => failed(h, result, "runs", here),
          onSuccess: ({ value }) =>
            value.runs.length === 0
              ? h.p
                  .class("muted")
                  .children(
                    "No runs yet. Pushing a branch with a .ore/ci.json starts one.",
                  )
              : h.ul.class("list").children(
                  ...value.runs.map((run, i) =>
                    h.li.key(run.id ?? `unstarted-${i}`).children(
                      statusBadge(h, run.status),
                      " ",
                      // Held for a deployment's approval: its reviewers
                      // decide on the environments page.
                      run.waiting !== undefined
                        ? h.a
                            .attr(
                              "href",
                              AppRoute.Environments.href({
                                params: { owner, name },
                                search: {},
                              }),
                            )
                            .children(shortRef(run.ref))
                        : run.id === null
                          ? h.strong(shortRef(run.ref))
                          : h.a
                              .attr(
                                "href",
                                AppRoute.CiRun.href({
                                  params: { owner, name, run: run.id },
                                  search: {},
                                }),
                              )
                              .children(shortRef(run.ref)),
                      h.p.class("muted").children(...runSummary(h, run)),
                      run.waiting !== undefined
                        ? h.p
                            .class("muted")
                            .children(
                              "Waiting for a reviewer to approve its deployment.",
                            )
                        : run.error === undefined && run.failure === undefined
                          ? null
                          : h.p
                              .class("muted")
                              .children(run.error ?? run.failure ?? ""),
                    ),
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
      ListCiRuns.layer,
      ListBranches.layer,
      ListTags.layer,
      GetCiInputs.layer,
    ]),
  );

export const CiRunPage = Html.component({
  name: "CiRunPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    run: Schema.String,
    error: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    detail: {
      query: GetCiRun,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        run: props.run,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`CI run · ${props.owner}/${props.name}`)],
    view: (h) => {
      const { owner, name, run } = h.props;
      const here = AppRoute.CiRun.href({
        params: { owner, name, run },
        search: {},
      });
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      return h.section(
        repoHeader(h, owner, name, "ci", h.queries.repo),
        formError(h, h.props.error),
        AsyncResult.match(h.queries.detail, {
          onInitial: () => loading(h, "run"),
          onFailure: (result) => failed(h, result, "run", here),
          onSuccess: ({ value }) => {
            // Only a run ore-ci still has, and that ended, can re-run.
            const finished = ["passed", "failed", "cancelled"].includes(
              value.status,
            );
            return [
              h.h2(statusBadge(h, value.status), " ", shortRef(value.ref)),
              h.p.class("muted").children(
                h.a
                  .attr(
                    "href",
                    AppRoute.Tree.href({
                      params: { owner, name },
                      search: { ref: value.sha },
                    }),
                  )
                  .children(h.code(value.sha.slice(0, 7))),
                ...runSummary(h, value).slice(1),
              ),
              value.failure === undefined
                ? null
                : h.p.attr("role", "alert").children(value.failure),
              value.status === "expired"
                ? h.p
                    .class("muted")
                    .children("This run is older than CI keeps its steps for.")
                : null,
              value.steps.length === 0
                ? null
                : h.ol.class("list").children(
                    ...value.steps.map((step) =>
                      h.li.key(step.name).children(
                        statusBadge(h, step.status),
                        " ",
                        h.strong(step.name),
                        h.span
                          .class("muted")
                          .children(
                            step.durationMs === undefined
                              ? ""
                              : ` · ${seconds(step.durationMs)}`,
                            step.cacheHit === true ? " · cache hit" : "",
                          ),
                        " ",
                        // A running step links its output only once some
                        // has been uploaded.
                        step.status === "running" && step.live !== true
                          ? null
                          : h.a
                              .attr(
                                "href",
                                `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/ci/runs/${encodeURIComponent(value.id)}/steps/${encodeURIComponent(step.name)}/log`,
                              )
                              .attr(
                                "download",
                                step.status === "running"
                                  ? undefined
                                  : `${step.name}.log`,
                              )
                              .attr(
                                "target",
                                step.status === "running"
                                  ? "_blank"
                                  : undefined,
                              )
                              .children(
                                step.status === "running"
                                  ? "Output so far"
                                  : "Download log",
                              ),
                        step.output === undefined
                          ? null
                          : [
                              " · ",
                              h.a
                                .attr(
                                  "href",
                                  `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/ci/runs/${encodeURIComponent(value.id)}/steps/${encodeURIComponent(step.name)}/output`,
                                )
                                .attr("download", "")
                                .children(
                                  `Download outputs (${size(step.output.bytes)})`,
                                ),
                            ],
                        step.error === undefined
                          ? null
                          : h.p.class("muted").children(step.error),
                      ),
                    ),
                  ),
              h.p(
                h.a.attr("href", here).children("Refresh"),
                " · ",
                h.a
                  .attr(
                    "href",
                    AppRoute.CiRuns.href({
                      params: { owner, name },
                      search: {},
                    }),
                  )
                  .children("All runs"),
              ),
              session === null ||
              !canWrite(h.queries.session, h.queries.repo) ||
              !finished
                ? null
                : writeForm(
                    h,
                    `${base}/ci/${encodeURIComponent(value.id)}/rerun`,
                    session.csrf,
                    h.button.attr("type", "submit").children("Re-run"),
                  ),
            ];
          },
        }),
      );
    },
  })
  .pipe(
    Component.provide([CurrentSession.layer, GetRepo.layer, GetCiRun.layer]),
  );
