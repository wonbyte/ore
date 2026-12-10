// Importing a GitHub repository's issues and pull requests
// (src/imports/github.ts): the running or last import's progress, the
// form that starts one and the button that stops it. Admins only, as the
// API: src/api/githubimport.ts.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetGithubImport, GetRepo } from "../api";
import type { GithubImport } from "../domain";
import { AppRoute } from "../routes";
import { failed, formError, loading, repoHeader, writeForm } from "../views";

const Props = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  error: Schema.optional(Schema.String),
  done: Schema.optional(Schema.String),
});

const DONE: Record<string, string> = {
  started:
    "Import started. It works through a few pages of GitHub a minute; refresh to see how far it got.",
  stopped: "Import stopped. What it brought over so far stays.",
  updating:
    "Update started: what is new on GitHub since the last import is added, and what changed there is brought up to date. Refresh to see how far it got.",
};

const PHASES: Record<string, string> = {
  labels: "labels",
  milestones: "milestones",
  items: "issues and pull requests",
  comments: "comments",
  index: "the search index",
};

function when(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

const BADGE: Record<string, string> = {
  running: "running",
  done: "passed",
  failed: "failed",
  cancelled: "not_started",
};

function counts(job: GithubImport): string {
  const c = job.counts;
  const parts = [
    `${c.issues} issues`,
    `${c.pulls} pull requests`,
    `${c.comments} comments`,
    `${c.labels} labels`,
    `${c.milestones} milestones`,
  ];
  if ((c.updated ?? 0) > 0) parts.push(`${c.updated} updated`);
  return c.skipped > 0
    ? `${parts.join(" · ")} · ${c.skipped} left out`
    : parts.join(" · ");
}

export const GithubImportPage = Html.component({
  name: "GithubImportPage",
  props: Props,
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    job: {
      query: GetGithubImport,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Import from GitHub · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const here = AppRoute.GithubImport.href({
        params: { owner, name },
        search: {},
      });
      const session =
        AsyncResult.isSuccess(h.queries.session) &&
        h.queries.session.value !== null &&
        h.queries.session.value.scope !== "read"
          ? h.queries.session.value
          : null;
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;

      const progress = (job: GithubImport) =>
        h.div
          .class("panel")
          .children(
            h.p(
              h.span
                .class("badge", `ci-${BADGE[job.state] ?? job.state}`)
                .children(job.state),
              " ",
              h.strong(job.source),
              h.span
                .class("muted")
                .children(
                  ` · started by ${job.by} on ${when(job.startedAt)}`,
                  job.finishedAt === undefined
                    ? ""
                    : ` · ended ${when(job.finishedAt)}`,
                ),
            ),
            h.p.children(counts(job)),
            job.state === "running"
              ? h.p
                  .class("muted")
                  .children(
                    `Now on ${PHASES[job.phase] ?? job.phase}`,
                    job.notBefore === undefined
                      ? ". "
                      : `, waiting for GitHub's rate limit until ${when(job.notBefore)}. `,
                    h.a.attr("href", here).children("Refresh"),
                  )
              : null,
            job.error === undefined
              ? null
              : h.p.class("form-error").children(job.error),
            job.state === "running" && session !== null
              ? writeForm(
                  h,
                  `${base}/settings/import/stop`,
                  session.csrf,
                  h.button.attr("type", "submit").children("Stop the import"),
                )
              : null,
          );

      const startForm = (csrf: string) =>
        writeForm(
          h,
          `${base}/settings/import`,
          csrf,
          h.label
            .attr("for", "github-source")
            .children("GitHub repository (owner/name or its URL)"),
          h.input.attrs({
            id: "github-source",
            name: "source",
            required: "",
            placeholder: "octocat/hello-world",
            autocomplete: "off",
          }),
          h.label
            .attr("for", "github-token")
            .children(
              "GitHub token (optional: needed for a private repository, and raises GitHub's rate limit)",
            ),
          h.input.attrs({
            id: "github-token",
            name: "token",
            type: "password",
            autocomplete: "off",
            maxlength: "1024",
          }),
          h.button
            .class("primary")
            .attr("type", "submit")
            .children("Import issues and pull requests"),
        );

      // An import that finished (or an update, which keeps where it read
      // from) can be brought up to date from the same GitHub repository.
      const updateForm = (csrf: string, job: GithubImport) =>
        writeForm(
          h,
          `${base}/settings/import`,
          csrf,
          h.input.attrs({ type: "hidden", name: "source", value: job.source }),
          h.input.attrs({ type: "hidden", name: "update", value: "1" }),
          h.p
            .class("muted")
            .children(
              `Bring this import up to date with ${job.source}: issues, pull requests and comments new on GitHub are added, and issues and pull requests that changed there get GitHub's title, text, state and labels. Comments, reactions and milestones given here stay.`,
            ),
          h.label
            .attr("for", "github-update-token")
            .children(
              "GitHub token (optional: needed for a private repository, and raises GitHub's rate limit)",
            ),
          h.input.attrs({
            id: "github-update-token",
            name: "token",
            type: "password",
            autocomplete: "off",
            maxlength: "1024",
          }),
          h.button
            .class("primary")
            .attr("type", "submit")
            .children("Update from GitHub"),
        );

      return h.section(
        repoHeader(h, owner, name, "settings", h.queries.repo),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        h.h2("Import issues and pull requests from GitHub"),
        h.p
          .class("muted")
          .children(
            "Brings a GitHub repository's labels, milestones, issues, pull requests and their comments into this one, each under its GitHub number, so #12 still means the same thing. Each text names its GitHub author and links to it there. Pull requests come closed or merged, as their branches stay on GitHub; review comments on lines of a diff are not brought. Only a repository with no issues or pull requests yet can be imported into, and nobody is notified.",
          ),
        AsyncResult.match(h.queries.job, {
          onInitial: () => loading(h, "import"),
          onFailure: (result) => failed(h, result, "import", here),
          onSuccess: ({ value }) => {
            const job = value.import;
            return [
              job === null
                ? h.p.class("muted").children("No import yet.")
                : progress(job),
              session === null || job?.state === "running"
                ? null
                : job !== null &&
                    (job.state === "done" || job.from !== undefined)
                  ? updateForm(session.csrf, job)
                  : startForm(session.csrf),
            ];
          },
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      GetGithubImport.layer,
    ]),
  );
