// Issues: a repository's list, and one issue with its comments.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetIssue, IssueComments, ListIssues } from "../api";
import type { Issue } from "../domain";
import { AppRoute } from "../routes";
import {
  date,
  failed,
  loading,
  markdown,
  pager,
  repoHeader,
  stateBadge,
} from "../views";

const STATES = ["open", "closed", "all"] as const;

function labels<Msg>(h: Html.H<Msg>, issue: Issue) {
  return issue.labels.map((label) =>
    h.span
      .key(label.name)
      .class("label")
      .attr("title", label.description)
      .attr(
        "style",
        `--label: #${/^[0-9a-f]{6}$/i.test(label.color) ? label.color : "888888"}`,
      )
      .children(label.name),
  );
}

export const IssuesPage = Html.component({
  name: "IssuesPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    state: Schema.Literals(STATES),
    before: Schema.optional(Schema.Number),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    issues: {
      query: ListIssues,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        state: props.state,
        before: props.before,
      }),
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Issues · ${props.owner}/${props.name}`)],
    view: (h) => {
      const { owner, name, state, before } = h.props;
      const here = (at: number | undefined) =>
        AppRoute.Issues.href({
          params: { owner, name },
          search: { state: state === "open" ? undefined : state, before: at },
        });
      return h.section(
        repoHeader(h, owner, name, "issues"),
        h.nav
          .class("filters")
          .attr("aria-label", "State")
          .children(
            STATES.map((s) =>
              h.a
                .key(s)
                .attr(
                  "href",
                  AppRoute.Issues.href({
                    params: { owner, name },
                    search: { state: s === "open" ? undefined : s },
                  }),
                )
                .class("filter", s === state && "active")
                .attr("aria-current", s === state ? "page" : "false")
                .children(s),
            ),
          ),
        AsyncResult.match(h.queries.issues, {
          onInitial: () => loading(h, "issues"),
          onFailure: (result) => failed(h, result, "repository", here(before)),
          onSuccess: ({ value }) => [
            value.issues.length === 0
              ? h.p
                  .class("muted")
                  .children(`No ${state === "all" ? "" : `${state} `}issues.`)
              : h.ul.class("list").children(
                  value.issues.map((issue) =>
                    h.li.key(String(issue.number)).children(
                      stateBadge(h, issue.state),
                      " ",
                      h.a
                        .attr(
                          "href",
                          AppRoute.Issue.href({
                            params: { owner, name, number: issue.number },
                          }),
                        )
                        .children(issue.title),
                      " ",
                      ...labels(h, issue),
                      h.p
                        .class("muted")
                        .children(
                          `#${issue.number} · opened ${date(issue.createdAt)} by ${issue.author}${issue.comments > 0 ? ` · ${issue.comments} comment(s)` : ""}`,
                        ),
                    ),
                  ),
                ),
            pager(h, before, value.next, here),
          ],
        }),
      );
    },
  })
  .pipe(Component.provide(ListIssues.layer));

export const IssuePage = Html.component({
  name: "IssuePage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Number,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    issue: {
      query: GetIssue,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
    comments: {
      query: IssueComments,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`#${props.number} · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      return h.section(
        repoHeader(h, owner, name, "issues"),
        AsyncResult.match(h.queries.issue, {
          onInitial: () => loading(h, "issue"),
          onFailure: (result) =>
            failed(
              h,
              result,
              "issue",
              AppRoute.Issue.href({
                params: { owner, name, number: h.props.number },
              }),
            ),
          onSuccess: ({ value: issue }) =>
            h.article(
              h.h2(
                issue.title,
                " ",
                h.span.class("muted").children(`#${issue.number}`),
              ),
              h.p(
                stateBadge(h, issue.state),
                ` opened ${date(issue.createdAt)} by ${issue.author}`,
                issue.closedByPull === undefined ? "" : ` · closed by `,
                issue.closedByPull === undefined
                  ? null
                  : h.a
                      .attr(
                        "href",
                        AppRoute.Pull.href({
                          params: { owner, name, number: issue.closedByPull },
                        }),
                      )
                      .children(`#${issue.closedByPull}`),
                issue.closeReason === undefined
                  ? ""
                  : ` (${issue.closeReason.replace("_", " ")})`,
              ),
              issue.labels.length === 0 ? null : h.p(...labels(h, issue)),
              issue.assignees.length === 0
                ? null
                : h.p
                    .class("muted")
                    .children(`Assigned to ${issue.assignees.join(", ")}`),
              markdown(h, issue.body),
            ),
        }),
        AsyncResult.match(h.queries.comments, {
          onInitial: () => null,
          onFailure: (result) =>
            failed(
              h,
              result,
              "comments",
              AppRoute.Issue.href({
                params: { owner, name, number: h.props.number },
              }),
            ),
          onSuccess: ({ value }) => [
            h.ol
              .class("comments")
              .children(
                value.comments.map((comment) =>
                  h.li
                    .key(comment.id)
                    .children(
                      h.p
                        .class("muted")
                        .children(
                          `${comment.author} · ${date(comment.createdAt)}`,
                        ),
                      markdown(h, comment.body),
                    ),
                ),
              ),
            value.next === null
              ? null
              : h.p
                  .class("muted")
                  .children(
                    `Only the first ${value.comments.length} comments are shown.`,
                  ),
          ],
        }),
      );
    },
  })
  .pipe(Component.provide([GetIssue.layer, IssueComments.layer]));
