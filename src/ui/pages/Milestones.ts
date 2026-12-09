// A repository's milestones, open or closed, each with its progress (the
// share of its issues closed) and a link to its issues. Writers, with a
// session that writes, create, change, close, reopen and delete them
// (form posts, src/api/forms.ts).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetRepo, RepoMilestones } from "../api";
import type { Milestone } from "../domain";
import { AppRoute } from "../routes";
import {
  MAX_MILESTONE_DESCRIPTION,
  MAX_MILESTONE_TITLE,
} from "../../catalog/limits";
import {
  failed,
  formError,
  loading,
  repoHeader,
  writeForm,
  writes,
} from "../views";

const DONE: Record<string, string> = {
  created: "Milestone created.",
  saved: "Milestone saved.",
  closed: "Milestone closed.",
  reopened: "Milestone reopened.",
  deleted: "Milestone deleted.",
};

// "Due 2027-01-31", and whether that day has passed (UTC) for an open one.
function due(milestone: Milestone, today: string): string {
  if (milestone.dueOn === null) return "No due date";
  return milestone.state === "open" && milestone.dueOn < today
    ? `Past due: ${milestone.dueOn}`
    : `Due ${milestone.dueOn}`;
}

export const MilestonesPage = Html.component({
  name: "MilestonesPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    state: Schema.Literals(["open", "closed"]),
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
    milestones: {
      query: RepoMilestones,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        state: props.state,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Milestones · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, state } = h.props;
      const here = (s: "open" | "closed") =>
        AppRoute.Milestones.href({
          params: { owner, name },
          search: { state: s === "open" ? undefined : s },
        });
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/milestones`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const csrf =
        session !== null && writes(session, role) ? session.csrf : null;
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      const today = new Date().toISOString().slice(0, 10);
      const fields = (prefix: string, milestone: Milestone | null) => [
        h.label.attr("for", `${prefix}-title`).children("Title"),
        h.input.attrs({
          id: `${prefix}-title`,
          name: "title",
          required: "",
          maxlength: String(MAX_MILESTONE_TITLE),
          value: milestone?.title ?? "",
        }),
        h.label.attr("for", `${prefix}-due`).children("Due date (optional)"),
        h.input.attrs({
          id: `${prefix}-due`,
          name: "dueOn",
          type: "date",
          value: milestone?.dueOn ?? "",
        }),
        h.label
          .attr("for", `${prefix}-description`)
          .children("Description (optional)"),
        h.input.attrs({
          id: `${prefix}-description`,
          name: "description",
          maxlength: String(MAX_MILESTONE_DESCRIPTION),
          value: milestone?.description ?? "",
        }),
      ];
      return h.section(
        repoHeader(h, owner, name, "issues", h.queries.repo),
        h.h2("Milestones"),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        h.nav
          .class("filters")
          .attr("aria-label", "Milestone state")
          .children(
            (["open", "closed"] as const).map((s) =>
              h.a
                .key(s)
                .attr("href", here(s))
                .class("filter", s === state && "active")
                .attr("aria-current", s === state ? "page" : "false")
                .children(s === "open" ? "Open" : "Closed"),
            ),
          ),
        csrf === null
          ? null
          : h.details
              .class("new")
              .children(
                h.summary("New milestone"),
                writeForm(
                  h,
                  base,
                  csrf,
                  ...fields("new-milestone", null),
                  h.button
                    .class("primary")
                    .attr("type", "submit")
                    .children("Create milestone"),
                ),
              ),
        AsyncResult.match(h.queries.milestones, {
          onInitial: () => loading(h, "milestones"),
          onFailure: (result) => failed(h, result, "milestones", here(state)),
          onSuccess: ({ value }) =>
            value.milestones.length === 0
              ? h.p
                  .class("muted")
                  .children(
                    state === "open"
                      ? "No open milestones."
                      : "No closed milestones.",
                  )
              : h.ul.class("list").children(
                  ...value.milestones.map((milestone, i) => {
                    const total = milestone.open + milestone.closed;
                    const hidden = h.input.attrs({
                      type: "hidden",
                      name: "id",
                      value: milestone.id,
                    });
                    return h.li.key(milestone.id).children(
                      h.p(
                        h.a
                          .attr(
                            "href",
                            AppRoute.Issues.href({
                              params: { owner, name },
                              search: {
                                state: "all",
                                milestone: milestone.title,
                              },
                            }),
                          )
                          .children(h.strong(milestone.title)),
                        " ",
                        h.span.class("muted").children(due(milestone, today)),
                      ),
                      h.progress.attrs({
                        max: String(Math.max(total, 1)),
                        value: String(milestone.closed),
                        "aria-label": `${milestone.title} progress`,
                      }),
                      h.p
                        .class("muted")
                        .children(
                          total === 0
                            ? "No issues yet."
                            : `${Math.round((milestone.closed / total) * 100)}% complete · ${milestone.open} open · ${milestone.closed} closed`,
                        ),
                      milestone.description === ""
                        ? null
                        : h.p(milestone.description),
                      csrf === null
                        ? null
                        : h.div.class("actions", "row-actions").children(
                            h.details.children(
                              h.summary(`Edit ${milestone.title}`),
                              writeForm(
                                h,
                                `${base}/edit`,
                                csrf,
                                hidden,
                                // What the page showed: only changes go.
                                h.input.attrs({
                                  type: "hidden",
                                  name: "shownTitle",
                                  value: milestone.title,
                                }),
                                h.input.attrs({
                                  type: "hidden",
                                  name: "shownDueOn",
                                  value: milestone.dueOn ?? "",
                                }),
                                h.input.attrs({
                                  type: "hidden",
                                  name: "shownDescription",
                                  value: milestone.description,
                                }),
                                ...fields(`milestone-${i}`, milestone),
                                h.button
                                  .class("primary")
                                  .attr("type", "submit")
                                  .children("Save"),
                              ),
                            ),
                            writeForm(
                              h,
                              `${base}/state`,
                              csrf,
                              hidden,
                              h.input.attrs({
                                type: "hidden",
                                name: "state",
                                value:
                                  milestone.state === "open"
                                    ? "closed"
                                    : "open",
                              }),
                              h.button
                                .attrs({
                                  type: "submit",
                                  "aria-label": `${milestone.state === "open" ? "Close" : "Reopen"} ${milestone.title}`,
                                })
                                .children(
                                  milestone.state === "open"
                                    ? "Close"
                                    : "Reopen",
                                ),
                            ),
                            h.details.children(
                              h.summary(`Delete ${milestone.title}…`),
                              h.p
                                .class("muted")
                                .children(
                                  "Its issues stay, without a milestone.",
                                ),
                              writeForm(
                                h,
                                `${base}/delete`,
                                csrf,
                                hidden,
                                h.button
                                  .attrs({
                                    type: "submit",
                                    "aria-label": `Delete ${milestone.title}`,
                                  })
                                  .children("Delete"),
                              ),
                            ),
                          ),
                    );
                  }),
                ),
        }),
        h.p(
          h.a
            .attr(
              "href",
              AppRoute.Issues.href({ params: { owner, name }, search: {} }),
            )
            .children("Back to issues"),
        ),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      RepoMilestones.layer,
    ]),
  );
