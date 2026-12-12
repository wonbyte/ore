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
  GetCiTestReport,
  ListCiBisects,
  GetRepo,
  ListBranches,
  ListCiRuns,
  ListTags,
} from "../api";
import type { CiInputs, CiRun } from "../domain";
import { AppRoute } from "../routes";
import {
  ciBadge,
  ciNotSetUp,
  ciOff,
  failed,
  formError,
  loading,
  repoHeader,
  writeForm,
  provenanceNote,
} from "../views";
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

const statusBadge = ciBadge;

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

function runSummary<Msg>(h: Html.H<Msg>, run: Omit<CiRun, "failure">) {
  return [
    h.code(run.sha.slice(0, 7)),
    ` on ${shortRef(run.ref)} · ${run.trigger} by ${run.by || "ore"}`,
    provenanceNote(h, run.provenance),
    `${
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
      if (ciOff(h.queries.repo))
        return h.section(
          repoHeader(h, owner, name, "ci", h.queries.repo),
          ciNotSetUp(h),
        );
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
          " · ",
          h.a
            .attr(
              "href",
              AppRoute.CiBisect.href({ params: { owner, name }, search: {} }),
            )
            .children("Bisect a failure"),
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
                    h.li.key(run.id ?? run.queued ?? `unstarted-${i}`).children(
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
                        : run.status === "queued" && run.queued !== undefined
                          ? h.p
                              .class("muted")
                              .children(
                                "Waiting for earlier runs of the same account to finish; it starts on its own.",
                              )
                          : run.error === undefined && run.failure === undefined
                            ? null
                            : h.p
                                .class("muted")
                                .children(run.error ?? run.failure ?? ""),
                      // A run still in its user's CI queue has no page:
                      // writers cancel it here.
                      run.status === "queued" &&
                        run.queued !== undefined &&
                        session !== null &&
                        canWrite(h.queries.session, h.queries.repo)
                        ? writeForm(
                            h,
                            `${base}/ci/${encodeURIComponent(run.queued)}/cancel`,
                            session.csrf,
                            h.button.attr("type", "submit").children("Cancel"),
                          )
                        : null,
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
      if (ciOff(h.queries.repo))
        return h.section(
          repoHeader(h, owner, name, "ci", h.queries.repo),
          ciNotSetUp(h),
        );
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
              value.failure?.error === undefined
                ? null
                : h.p.attr("role", "alert").children(value.failure.error),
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
                        step.report === undefined
                          ? null
                          : [
                              " · ",
                              h.a
                                .attr(
                                  "href",
                                  AppRoute.CiTests.href({
                                    params: {
                                      owner,
                                      name,
                                      run: value.id,
                                      step: step.name,
                                    },
                                    search: {},
                                  }),
                                )
                                .children("Test results"),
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
              session === null ||
              !canWrite(h.queries.session, h.queries.repo) ||
              finished
                ? null
                : writeForm(
                    h,
                    `${base}/ci/${encodeURIComponent(value.id)}/cancel`,
                    session.csrf,
                    h.button.attr("type", "submit").children("Cancel"),
                  ),
              // A passed tag run can attach its release steps' outputs
              // to the tag's release again.
              session === null ||
              !canWrite(h.queries.session, h.queries.repo) ||
              value.status !== "passed" ||
              !value.ref.startsWith("refs/tags/")
                ? null
                : writeForm(
                    h,
                    `${base}/ci/${encodeURIComponent(value.id)}/release`,
                    session.csrf,
                    h.button
                      .attr("type", "submit")
                      .children("Attach outputs to the release"),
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

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? "" : "s"}`;
}

// One step's test reports: the counts, then each case that failed with
// its message and output. All of it is the repository's own text, shown
// as text.
export const CiTestsPage = Html.component({
  name: "CiTestsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    run: Schema.String,
    step: Schema.String,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    report: {
      query: GetCiTestReport,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        run: props.run,
        step: props.step,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Tests · ${props.step} · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, run, step } = h.props;
      if (ciOff(h.queries.repo))
        return h.section(
          repoHeader(h, owner, name, "ci", h.queries.repo),
          ciNotSetUp(h),
        );
      const here = AppRoute.CiTests.href({
        params: { owner, name, run, step },
        search: {},
      });
      const back = AppRoute.CiRun.href({
        params: { owner, name, run },
        search: {},
      });
      return h.section(
        repoHeader(h, owner, name, "ci", h.queries.repo),
        AsyncResult.match(h.queries.report, {
          onInitial: () => loading(h, "test results"),
          onFailure: (result) => failed(h, result, "test results", here),
          onSuccess: ({ value }) => {
            const broken = value.failures + value.errors;
            return [
              h.h2(
                statusBadge(h, broken > 0 ? "failed" : "passed"),
                " ",
                "Tests · ",
                step,
              ),
              h.p
                .class("muted")
                .children(
                  [
                    plural(value.tests, "test"),
                    `${value.passed} passed`,
                    value.failures > 0 ? `${value.failures} failed` : null,
                    value.errors > 0 ? plural(value.errors, "error") : null,
                    value.skipped > 0 ? `${value.skipped} skipped` : null,
                    value.timeMs > 0 ? seconds(value.timeMs) : null,
                    plural(value.files, "report"),
                  ]
                    .filter((part) => part !== null)
                    .join(" · "),
                ),
              value.tests === 0
                ? h.p.class("muted").children("The reports hold no test cases.")
                : null,
              value.failed.length === 0
                ? null
                : h.ol.class("list").children(
                    ...value.failed.map((each, index) =>
                      h.li.key(String(index)).children(
                        statusBadge(h, "failed"),
                        " ",
                        h.strong(each.name),
                        h.span.class("muted").children(
                          [
                            each.classname ?? each.suite,
                            each.file,
                            each.kind === "error" ? "error" : null,
                          ]
                            .filter(
                              (part): part is string =>
                                part !== undefined &&
                                part !== null &&
                                part !== "",
                            )
                            .map((part) => ` · ${part}`)
                            .join(""),
                        ),
                        each.message === undefined
                          ? null
                          : h.p.children(each.message),
                        each.detail === undefined
                          ? null
                          : h.details(
                              h.summary("Output"),
                              h.pre.children(h.code(each.detail)),
                            ),
                      ),
                    ),
                  ),
              value.truncated
                ? h.p
                    .class("muted")
                    .children(
                      "Only part of the reports is shown: they hold more than ore reads.",
                    )
                : null,
              value.unreadable.length === 0
                ? null
                : h.p
                    .class("muted")
                    .children(
                      `Not JUnit XML, so skipped: ${value.unreadable.join(", ")}`,
                    ),
            ];
          },
        }),
        h.p(h.a.attr("href", back).children("Back to the run")),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetCiTestReport.layer]));

function commitLink<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  sha: string,
) {
  return h.a
    .attr("href", AppRoute.Commit.href({ params: { owner, name, sha } }))
    .children(h.code(sha.slice(0, 7)));
}

// CI bisects: which commit broke a branch's pipeline. Writers name a good
// commit (and a bad one, or the branch's tip); ore runs the middle commit
// and halves until one is left.
export const CiBisectPage = Html.component({
  name: "CiBisectPage",
  props: Props,
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    bisects: {
      query: ListCiBisects,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Bisect · ${props.owner}/${props.name}`)],
    view: (h) => {
      const { owner, name } = h.props;
      if (ciOff(h.queries.repo))
        return h.section(
          repoHeader(h, owner, name, "ci", h.queries.repo),
          ciNotSetUp(h),
        );
      const here = AppRoute.CiBisect.href({
        params: { owner, name },
        search: {},
      });
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const writer =
        session !== null && canWrite(h.queries.session, h.queries.repo);
      return h.section(
        repoHeader(h, owner, name, "ci", h.queries.repo),
        formError(h, h.props.error),
        h.h2("Bisect a failure"),
        h.p
          .class("muted")
          .children(
            "Find the first commit on a branch whose CI run fails: ore runs the commit halfway between a good one and a bad one, keeps the half the result points to, and repeats. Steps that hold credentials are left out.",
          ),
        !writer || session === null
          ? null
          : writeForm(
              h,
              `${base}/ci/bisects`,
              session.csrf,
              h.label.children(
                "Good commit ",
                h.input.attrs({
                  name: "good",
                  required: "required",
                  pattern: "[0-9a-f]{40}",
                  placeholder: "full commit id whose run passed",
                  size: "42",
                }),
              ),
              h.label.children(
                "Bad commit ",
                h.input.attrs({
                  name: "bad",
                  pattern: "[0-9a-f]{40}",
                  placeholder: "the branch's tip",
                  size: "42",
                }),
              ),
              h.label.children(
                "Branch ",
                h.input.attrs({
                  name: "branch",
                  placeholder: "the default branch",
                }),
              ),
              h.button
                .class("primary")
                .attr("type", "submit")
                .children("Start bisecting"),
            ),
        AsyncResult.match(h.queries.bisects, {
          onInitial: () => loading(h, "bisects"),
          onFailure: (result) => failed(h, result, "bisects", here),
          onSuccess: ({ value }) =>
            value.bisects.length === 0
              ? h.p.class("muted").children("No bisects yet.")
              : h.ol.class("list").children(
                  ...value.bisects.map((bisect) =>
                    h.li.key(bisect.id).children(
                      ciBadge(
                        h,
                        bisect.state === "found"
                          ? "failed"
                          : bisect.state === "running"
                            ? "running"
                            : "cancelled",
                      ),
                      " ",
                      h.strong(bisect.branch),
                      " ",
                      commitLink(h, owner, name, bisect.good),
                      "..",
                      commitLink(h, owner, name, bisect.bad),
                      h.span
                        .class("muted")
                        .children(` · by ${bisect.by} · ${when(bisect.at)}`),
                      bisect.state === "found" && bisect.culprit !== undefined
                        ? h.p.children(
                            "First failing commit: ",
                            commitLink(h, owner, name, bisect.culprit),
                          )
                        : null,
                      bisect.state === "running"
                        ? h.p
                            .class("muted")
                            .children(
                              `${bisect.remaining ?? 0} commits suspected, at most ${bisect.stepsLeft ?? 0} more runs.`,
                              bisect.probe === undefined
                                ? ""
                                : ` Testing ${bisect.probe.sha.slice(0, 7)}.`,
                            )
                        : null,
                      bisect.reason === undefined
                        ? null
                        : h.p.class("muted").children(bisect.reason),
                      bisect.tried.length === 0
                        ? null
                        : h.ul.children(
                            ...bisect.tried.map((tried) =>
                              h.li.key(tried.sha).children(
                                ciBadge(h, tried.passed ? "passed" : "failed"),
                                " ",
                                tried.run === null
                                  ? h.code(tried.sha.slice(0, 7))
                                  : h.a
                                      .attr(
                                        "href",
                                        AppRoute.CiRun.href({
                                          params: {
                                            owner,
                                            name,
                                            run: tried.run,
                                          },
                                          search: {},
                                        }),
                                      )
                                      .children(h.code(tried.sha.slice(0, 7))),
                              ),
                            ),
                          ),
                      bisect.state !== "running" || !writer || session === null
                        ? null
                        : writeForm(
                            h,
                            `${base}/ci/bisects/${encodeURIComponent(bisect.id)}/stop`,
                            session.csrf,
                            h.button.attr("type", "submit").children("Stop"),
                          ),
                    ),
                  ),
                ),
        }),
        h.p(
          h.a.attr("href", here).children("Refresh"),
          " · ",
          h.a
            .attr(
              "href",
              AppRoute.CiRuns.href({ params: { owner, name }, search: {} }),
            )
            .children("All runs"),
        ),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      ListCiBisects.layer,
    ]),
  );
