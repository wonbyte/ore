// Pull requests: a repository's list, and one pull request with what
// stands between it and a merge.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { describeBlocker, type Blocker } from "../../api/blocker";
import { GetPull, ListPulls } from "../api";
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

const STATES = ["open", "merged", "closed", "all"] as const;

export const PullsPage = Html.component({
  name: "PullsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    state: Schema.Literals(STATES),
    before: Schema.optional(Schema.Number),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    pulls: {
      query: ListPulls,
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
    head: ({ props }) => [
      Head.title(`Pull requests · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, state, before } = h.props;
      const here = (at: number | undefined) =>
        AppRoute.Pulls.href({
          params: { owner, name },
          search: { state: state === "open" ? undefined : state, before: at },
        });
      return h.section(
        repoHeader(h, owner, name, "pulls"),
        h.nav
          .class("filters")
          .attr("aria-label", "State")
          .children(
            STATES.map((s) =>
              h.a
                .key(s)
                .attr(
                  "href",
                  AppRoute.Pulls.href({
                    params: { owner, name },
                    search: { state: s === "open" ? undefined : s },
                  }),
                )
                .class("filter", s === state && "active")
                .attr("aria-current", s === state ? "page" : "false")
                .children(s),
            ),
          ),
        AsyncResult.match(h.queries.pulls, {
          onInitial: () => loading(h, "pull requests"),
          onFailure: (result) => failed(h, result, "repository", here(before)),
          onSuccess: ({ value }) => [
            value.pulls.length === 0
              ? h.p
                  .class("muted")
                  .children(
                    `No ${state === "all" ? "" : `${state} `}pull requests.`,
                  )
              : h.ul.class("list").children(
                  value.pulls.map((pull) =>
                    h.li.key(String(pull.number)).children(
                      stateBadge(h, pull.state),
                      " ",
                      h.a
                        .attr(
                          "href",
                          AppRoute.Pull.href({
                            params: { owner, name, number: pull.number },
                          }),
                        )
                        .children(pull.title),
                      h.p
                        .class("muted")
                        .children(
                          `#${pull.number} · ${pull.head} → ${pull.base} · opened ${date(pull.createdAt)} by ${pull.author}`,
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
  .pipe(Component.provide(ListPulls.layer));

export const PullPage = Html.component({
  name: "PullPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Number,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    pull: {
      query: GetPull,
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
        repoHeader(h, owner, name, "pulls"),
        AsyncResult.match(h.queries.pull, {
          onInitial: () => loading(h, "pull request"),
          onFailure: (result) =>
            failed(
              h,
              result,
              "pull request",
              AppRoute.Pull.href({
                params: { owner, name, number: h.props.number },
              }),
            ),
          onSuccess: ({ value: pull }) =>
            h.article(
              h.h2(
                pull.title,
                " ",
                h.span.class("muted").children(`#${pull.number}`),
              ),
              h.p(
                stateBadge(h, pull.state),
                ` ${pull.author} wants to merge `,
                pull.commits === undefined ? "" : `${pull.commits} commit(s) `,
                "from ",
                h.code(pull.head),
                " into ",
                h.code(pull.base),
                ` · opened ${date(pull.createdAt)}`,
              ),
              markdown(h, pull.body),
              pull.state !== "open"
                ? null
                : h.aside
                    .class("merge-box")
                    .children(
                      h.h3("Merge"),
                      pull.reviewDecision === undefined
                        ? null
                        : h.p(
                            `Review: ${pull.reviewDecision.replace("_", " ")}`,
                          ),
                      (pull.blockers ?? []).length === 0
                        ? h.p.class("ok").children("Nothing blocks this merge.")
                        : h.ul.children(
                            (pull.blockers ?? []).map((blocker, i) =>
                              h.li
                                .key(String(i))
                                .children(describeBlocker(blocker as Blocker)),
                            ),
                          ),
                    ),
            ),
        }),
      );
    },
  })
  .pipe(Component.provide(GetPull.layer));
