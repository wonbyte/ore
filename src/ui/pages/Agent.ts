// An agent's page (/settings/agents/:login): the quotas its owner set on
// it and their use now, a form to change them (its owner or a site
// administrator, in an admin-scoped session), and what it did, newest
// first, in the repositories the viewer may read (src/api/agents.ts).
// Anyone else is told the page is not theirs.

import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { AgentActivityQuery, AgentQuotasQuery, CurrentSession } from "../api";
import type { AgentActivityEntry } from "../domain";
import { AppRoute } from "../routes";
import {
  failed,
  formError,
  loading,
  pager,
  provenanceNote,
  writeForm,
} from "../views";

// The quotas, in the order the form shows them, with what each counts
// (src/catalog/agents.ts, QUOTA_COUNTS).
const QUOTAS: readonly (readonly [string, string])[] = [
  ["pullsPerDay", "Pull requests opened a day"],
  ["pushesPerHour", "Pushes an hour"],
  ["commentsPerHour", "Comments, reviews and replies an hour"],
  ["ciRunsPerDay", "CI runs started a day"],
  ["concurrentCiRuns", "CI runs at once"],
];

const DONE: Record<string, string> = { quotas: "Quotas saved." };

// What one entry says the agent did.
export function activityText(entry: AgentActivityEntry): string {
  const ref = entry.ref?.replace(/^refs\/(heads|tags)\//, "") ?? "";
  switch (entry.type) {
    case "push":
      return entry.action === "delete"
        ? `deleted ${ref}`
        : `pushed ${entry.sha?.slice(0, 7) ?? ""} to ${ref}`;
    case "pull_request":
      return `${entry.action.replaceAll("_", " ")} pull request #${entry.number ?? ""}`;
    case "issue":
      return `${entry.action.replaceAll("_", " ")} issue #${entry.number ?? ""}`;
    case "ci_run":
      return `${entry.action} a CI run of ${ref}`;
    default:
      return entry.action;
  }
}

function entryHref(entry: AgentActivityEntry): string {
  const repo = `/${encodeURIComponent(entry.owner)}/${encodeURIComponent(entry.name)}`;
  if (entry.type === "pull_request" && entry.number !== undefined)
    return `${repo}/pulls/${entry.number}`;
  if (entry.type === "issue" && entry.number !== undefined)
    return `${repo}/issues/${entry.number}`;
  if (entry.type === "ci_run") return `${repo}/ci`;
  return repo;
}

export const AgentPage = Html.component({
  name: "AgentPage",
  props: Schema.Struct({
    login: Schema.String,
    before: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    // Asked once someone is signed in.
    quotas: {
      query: AgentQuotasQuery,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.session) && queries.session.value !== null
          ? { login: props.login }
          : undefined,
    },
    activity: {
      query: AgentActivityQuery,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.session) && queries.session.value !== null
          ? {
              login: props.login,
              ...(props.before ? { before: props.before } : {}),
            }
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`${props.login} · agent`)],
    view: (h) => {
      const { login } = h.props;
      const href = (before: string | undefined) =>
        AppRoute.Agent.href({ params: { login }, search: { before } });
      const here = href(h.props.before);
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const title = h.h1(
        h.a
          .attr("href", AppRoute.Owner.href({ params: { owner: login } }))
          .children(login),
        " · agent",
      );
      if (session === null)
        return h.section(
          title,
          h.p(
            h.a
              .attr("href", AppRoute.Login.href({ search: { next: here } }))
              .children("Sign in"),
            " to see this agent's quotas and activity.",
          ),
        );
      const refused =
        AsyncResult.isFailure(h.queries.quotas) &&
        Option.getOrUndefined(AsyncResult.error(h.queries.quotas))?.status ===
          403;
      if (refused)
        return h.section(
          title,
          h.p(
            "Only this agent's owner, a site administrator or the agent itself can see its quotas and activity.",
          ),
        );
      const quotas = AsyncResult.isSuccess(h.queries.quotas)
        ? h.queries.quotas.value
        : null;
      // The owner changes them here, in an admin-scoped session (a site
      // administrator through the API); never the agent itself.
      const csrf =
        quotas !== null &&
        session.scope === "admin" &&
        session.login !== login &&
        session.login === quotas.owner
          ? session.csrf
          : null;
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      return h.section.class("agent").children(
        title,
        quotas === null || quotas.owner === null
          ? null
          : h.p
              .class("muted")
              .children(
                "Works for ",
                h.a
                  .attr(
                    "href",
                    AppRoute.Owner.href({ params: { owner: quotas.owner } }),
                  )
                  .children(quotas.owner),
                ", who answers for it.",
              ),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        h.h2("Quotas"),
        AsyncResult.match(h.queries.quotas, {
          onInitial: () => loading(h, "the quotas"),
          onFailure: (result) => failed(h, result, "agent", here),
          onSuccess: ({ value }) => {
            const rows = QUOTAS.map(([name, label]) => {
              const limit = value.quotas[name] ?? null;
              const use = value.usage[name] ?? null;
              return h.tr.key(name).children(
                h.th.attr("scope", "row").children(label),
                h.td(limit === null ? "off" : String(limit)),
                h.td(
                  use === null
                    ? name === "concurrentCiRuns"
                      ? `at most ${value.ciPlaces}, as for everyone`
                      : ""
                    : `${use.used} used until ${use.resetsAt.slice(11, 16)} UTC`,
                ),
                csrf === null
                  ? null
                  : h.td(
                      h.input.attrs({
                        type: "number",
                        min: "0",
                        name,
                        "aria-label": label,
                        placeholder: "off",
                        value: limit === null ? "" : String(limit),
                      }),
                    ),
              );
            });
            const table = h.table
              .class("agent-quotas")
              .children(
                h.thead(
                  h.tr(
                    h.th.attr("scope", "col").children("Quota"),
                    h.th.attr("scope", "col").children("Limit"),
                    h.th.attr("scope", "col").children("Now"),
                    csrf === null
                      ? null
                      : h.th.attr("scope", "col").children("New limit"),
                  ),
                ),
                h.tbody(...rows),
              );
            return csrf === null
              ? table
              : writeForm(
                  h,
                  `/settings/agents/${encodeURIComponent(login)}/quotas`,
                  csrf,
                  table,
                  h.button
                    .class("primary")
                    .attr("type", "submit")
                    .children("Save quotas"),
                  h.span
                    .class("muted small")
                    .children(" An empty field turns that quota off."),
                );
          },
        }),
        h.h2("Activity"),
        AsyncResult.match(h.queries.activity, {
          onInitial: () => loading(h, "the activity"),
          onFailure: (result) => failed(h, result, "activity", here),
          onSuccess: ({ value }) => [
            value.entries.length === 0
              ? h.p
                  .class("muted")
                  .children(
                    h.props.before === undefined
                      ? "Nothing recorded in the last 14 days in repositories you can read."
                      : "Nothing older.",
                  )
              : h.ol.class("list agent-activity").children(
                  ...value.entries.map((entry) =>
                    h.li.key(entry.id).children(
                      h.span(
                        h.a
                          .attr(
                            "href",
                            AppRoute.Repo.href({
                              params: { owner: entry.owner, name: entry.name },
                            }),
                          )
                          .children(`${entry.owner}/${entry.name}`),
                        " ",
                        h.a
                          .attr("href", entryHref(entry))
                          .children(activityText(entry)),
                        provenanceNote(h, entry.provenance),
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
            value.dropped > 0
              ? h.p
                  .class("muted small")
                  .children(
                    `${value.dropped} more actions in these hours were done but not kept (the log keeps 60 an hour).`,
                  )
              : null,
            pager(h, h.props.before, value.next, href),
          ],
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      AgentQuotasQuery.layer,
      AgentActivityQuery.layer,
    ]),
  );
