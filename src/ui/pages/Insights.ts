// A repository's insights: commits by week over the last year, and who
// wrote them, from the branch's first-parent line (src/api/insights.ts).
// The chart is plain boxes, one per week, each sized against the busiest
// week; screen readers get a sentence for the year and a label per week.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetContributors, GetRepo } from "../api";
import type { Contributors } from "../domain";
import { AppRoute } from "../routes";
import { avatar, date, failed, loading, plural, repoHeader } from "../views";

function activity<Msg>(
  h: Html.H<Msg>,
  weeks: Contributors["weeks"],
): View.Content<Msg> {
  const busiest = Math.max(1, ...weeks.map((week) => week.commits));
  const total = weeks.reduce((sum, week) => sum + week.commits, 0);
  // The first week whose count is known: older ones were past the read.
  const first = weeks.find((week) => week.counted);
  const partial = weeks[0] !== undefined && !weeks[0].counted;
  return h.div.class("insights-card").children(
    h.div
      .class("insights-card-head")
      .children(
        h.h3("Commits by week"),
        h.span
          .class("muted")
          .children(
            first === undefined
              ? ""
              : `${plural(total, "commit")} since ${date(first.start)}${partial ? " (older weeks not counted)" : ""}`,
          ),
      ),
    h.ol
      .class("week-chart")
      .attr(
        "aria-label",
        `${plural(total, "commit")} since ${first === undefined ? "" : date(first.start)}; busiest week ${plural(total === 0 ? 0 : busiest, "commit")}`,
      )
      .children(
        weeks.map((week) => {
          const label = week.counted
            ? `Week of ${date(week.start)}: ${plural(week.commits, "commit")}`
            : `Week of ${date(week.start)}: not counted`;
          return h.li
            .key(week.start)
            .attr("title", label)
            .attr("aria-label", label)
            .class(!week.counted ? "uncounted" : week.commits === 0 && "empty")
            .attr(
              "style",
              `--bar: ${week.commits === 0 ? 0 : Math.max(4, Math.round((week.commits / busiest) * 100))}%`,
            );
        }),
      ),
  );
}

function contributors<Msg>(
  h: Html.H<Msg>,
  value: Contributors,
): View.Content<Msg> {
  const top = value.contributors[0]?.commits ?? 1;
  return h.div.class("insights-card").children(
    h.div
      .class("insights-card-head")
      .children(
        h.h3("Contributors"),
        h.span
          .class("muted")
          .children(
            value.contributorCount > value.contributors.length
              ? `Top ${value.contributors.length} of ${value.contributorCount}`
              : plural(value.contributorCount, "person", "people"),
          ),
      ),
    value.contributors.length === 0
      ? h.p.class("muted").children("No commits on this branch yet.")
      : h.ol.class("contributor-list").children(
          value.contributors.map((person, index) =>
            h.li.key(`${index}:${person.name}`).children(
              h.span.class("contributor-rank").children(`${index + 1}`),
              avatar(h, person.name),
              h.div
                .class("contributor-main")
                .children(
                  h.strong(person.name),
                  h.span
                    .class("muted")
                    .children(
                      person.firstAt.slice(0, 10) === person.lastAt.slice(0, 10)
                        ? date(person.lastAt)
                        : `${date(person.firstAt)} – ${date(person.lastAt)}`,
                    ),
                ),
              h.div
                .class("contributor-share")
                .attr("aria-hidden", "true")
                .children(
                  h.span.attr(
                    "style",
                    `--bar: ${Math.max(2, Math.round((person.commits / top) * 100))}%`,
                  ),
                ),
              h.span
                .class("contributor-commits")
                .children(plural(person.commits, "commit")),
            ),
          ),
        ),
  );
}

export const InsightsPage = Html.component({
  name: "InsightsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    ref: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    insights: {
      query: GetContributors,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        ref: props.ref,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Insights · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, ref } = h.props;
      const here = AppRoute.Insights.href({
        params: { owner, name },
        search: { ref },
      });
      return h.section(
        repoHeader(h, owner, name, "insights", h.queries.repo),
        AsyncResult.match(h.queries.insights, {
          onInitial: () => loading(h, "insights"),
          onFailure: (result) => failed(h, result, "repository", here),
          onSuccess: ({ value }) =>
            h.div
              .class("insights")
              .children(
                h.p
                  .class("insights-summary")
                  .children(
                    plural(value.commits, "commit"),
                    " on ",
                    h.code(value.ref),
                    value.complete
                      ? " (first-parent line)"
                      : ` (the newest ${value.commits} on its first-parent line)`,
                  ),
                activity(h, value.weeks),
                contributors(h, value),
              ),
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetContributors.layer]));
