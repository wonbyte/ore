// The viewer's work (/work): the issues and pull requests they opened,
// are assigned to or are asked to review, across every repository they
// can read, newest activity first (src/api/work.ts).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { ListWork } from "../api";
import { AppRoute } from "../routes";
import { draftBadge, failed, loading, stateBadge, when } from "../views";

type Kind = "issue" | "pull";
type Role = "author" | "assignee" | "reviewer";
type State = "open" | "closed";

const ROLE_FILTERS: readonly {
  readonly role: Role | undefined;
  readonly text: string;
}[] = [
  { role: undefined, text: "Everything" },
  { role: "author", text: "Created" },
  { role: "assignee", text: "Assigned" },
  { role: "reviewer", text: "Review requests" },
];

const KIND_FILTERS: readonly {
  readonly kind: Kind | undefined;
  readonly text: string;
}[] = [
  { kind: undefined, text: "All" },
  { kind: "issue", text: "Issues" },
  { kind: "pull", text: "Pull requests" },
];

const ROLE_WORDS: Record<string, string> = {
  author: "author",
  assignee: "assigned",
  reviewer: "review requested",
};

export const WorkPage = Html.component({
  name: "WorkPage",
  props: Schema.Struct({
    kind: Schema.optional(Schema.Literals(["issue", "pull"])),
    role: Schema.optional(Schema.Literals(["author", "assignee", "reviewer"])),
    state: Schema.optional(Schema.Literals(["open", "closed"])),
    before: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    work: {
      query: ListWork,
      args: ({ props }) => ({
        kind: props.kind,
        role: props.role,
        state: props.state,
        before: props.before,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Your work")],
    view: (h) => {
      const { kind, role, before } = h.props;
      const state: State = h.props.state ?? "open";
      const href = (change: {
        kind?: Kind | undefined;
        role?: Role | undefined;
        state?: State | undefined;
        before?: string | undefined;
      }) => {
        const next = { kind, role, state, ...change };
        return AppRoute.Work.href({
          search: {
            kind: next.kind,
            role: next.role,
            state: next.state === "open" ? undefined : next.state,
            before: "before" in change ? change.before : undefined,
          },
        });
      };
      const counts = AsyncResult.isSuccess(h.queries.work)
        ? h.queries.work.value.counts
        : null;
      return h.section.class("work").children(
        h.header.class("dashboard-head").children(
          h.div(
            h.h1("Your work"),
            h.p
              .class("muted")
              .children(
                "Issues and pull requests you opened, are assigned to or are asked to review.",
              ),
          ),
          h.nav
            .class("segmented")
            .attr("aria-label", "Kind")
            .children(
              KIND_FILTERS.map((filter) =>
                h.a
                  .key(filter.text)
                  .class("segment", filter.kind === kind && "active")
                  .attr("aria-current", filter.kind === kind ? "page" : "false")
                  .attr("href", href({ kind: filter.kind }))
                  .children(filter.text),
              ),
            ),
        ),
        h.div.class("work-layout").children(
          h.nav
            .class("work-roles")
            .attr("aria-label", "Role")
            .children(
              ROLE_FILTERS.map((filter) =>
                h.a
                  .key(filter.text)
                  .class("work-role", filter.role === role && "active")
                  .attr("aria-current", filter.role === role ? "page" : "false")
                  .attr("href", href({ role: filter.role }))
                  .children(filter.text),
              ),
            ),
          h.div.class("work-main").children(
            h.nav
              .class("filters")
              .attr("aria-label", "State")
              .children(
                (["open", "closed"] as const).map((s) =>
                  h.a
                    .key(s)
                    .class("filter", s === state && "active")
                    .attr("aria-current", s === state ? "page" : "false")
                    .attr("href", href({ state: s }))
                    .children(
                      s === "open" ? "Open" : "Closed",
                      counts === null
                        ? null
                        : h.span.class("count").children(String(counts[s])),
                    ),
                ),
              ),
            AsyncResult.match(h.queries.work, {
              onInitial: () => loading(h, "your work"),
              onFailure: (result) => failed(h, result, "work", href({})),
              onSuccess: ({ value }) => [
                value.items.length === 0
                  ? h.div
                      .class("blankslate")
                      .children(
                        h.p.children(
                          h.strong(
                            value.next !== null
                              ? "Nothing to show on this page."
                              : before !== undefined
                                ? "No more here."
                                : state === "open"
                                  ? "Nothing open needs you."
                                  : "Nothing closed yet.",
                          ),
                        ),
                        h.p
                          .class("muted")
                          .children(
                            value.next !== null
                              ? "Older ones follow: see Older below."
                              : "Issues and pull requests show up here when you open one, are assigned or are asked for a review.",
                          ),
                      )
                  : h.ul.class("list work-list").children(
                      value.items.map((item) => {
                        const params = {
                          owner: item.owner,
                          name: item.name,
                          number: item.number,
                        };
                        const link =
                          item.kind === "pull"
                            ? AppRoute.Pull.href({ params })
                            : AppRoute.Issue.href({ params });
                        return h.li
                          .key(`${item.repo}/${item.kind}/${item.number}`)
                          .children(
                            h.div
                              .class("work-row")
                              .children(
                                stateBadge(h, item.state),
                                draftBadge(h, item),
                                h.a
                                  .class("work-title")
                                  .attr("href", link)
                                  .children(item.title),
                              ),
                            h.p.class("muted small").children(
                              h.a
                                .attr(
                                  "href",
                                  AppRoute.Repo.href({
                                    params: {
                                      owner: item.owner,
                                      name: item.name,
                                    },
                                  }),
                                )
                                .children(item.repo),
                              ` ${item.kind === "pull" ? "pull request" : "issue"} #${item.number} · updated `,
                              when(h, item.at),
                              ...item.roles.map((each) => [
                                " ",
                                h.span
                                  .key(each)
                                  .class("badge")
                                  .children(ROLE_WORDS[each] ?? each),
                              ]),
                            ),
                          );
                      }),
                    ),
                h.p
                  .class("pager")
                  .children(
                    before !== undefined
                      ? h.a.attr("href", href({})).children("Newest")
                      : null,
                    value.next === null
                      ? null
                      : h.a
                          .attr("href", href({ before: value.next }))
                          .children("Older"),
                  ),
              ],
            }),
          ),
        ),
      );
    },
  })
  .pipe(Component.provide([ListWork.layer]));
