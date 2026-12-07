// A person's contribution graph: one square per day over the last year,
// a column per week (Sunday at the top), shaded by how much they did that
// day relative to their busiest day. Plain HTML and CSS, no script.

import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { Contributions } from "./domain";
import { AppRoute } from "./routes";

const DAY_MS = 86_400_000;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

// 0 for nothing; otherwise 1 to 4 by quarter of the busiest day.
export function level(count: number, busiest: number): number {
  if (count <= 0 || busiest <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((count / busiest) * 4)));
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function longDate(date: Date): string {
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

export function contributionGraph<Msg>(
  h: Html.H<Msg>,
  data: Contributions,
): View.Content<Msg> {
  const counts = new Map(data.days.map((day) => [day.date, day.count]));
  const busiest = Math.max(0, ...data.days.map((day) => day.count));
  const start = Date.parse(`${data.from}T00:00:00Z`);
  const end = Date.parse(`${data.to}T00:00:00Z`);
  const weeks: Date[][] = [];
  for (let at = start; at <= end; at += DAY_MS) {
    const date = new Date(at);
    if (date.getUTCDay() === 0 || weeks.length === 0) weeks.push([]);
    weeks[weeks.length - 1]!.push(date);
  }
  // A month's name over the first week that starts in it (not over a
  // first column too narrow to hold it).
  const months = weeks.flatMap((week, column) => {
    const first = week[0]!;
    const previous = column === 0 ? null : weeks[column - 1]![0]!;
    const starts =
      previous === null
        ? first.getUTCDate() <= 7
        : previous.getUTCMonth() !== first.getUTCMonth();
    return starts
      ? [
          h.span
            .key(String(column))
            .attr("style", `grid-column: ${column + 1}`)
            .children(MONTHS[first.getUTCMonth()]!),
        ]
      : [];
  });
  const { commits, issues, pulls, reviews } = data.kinds;
  return h.section.class("contrib").children(
    h.h2(
      plural(data.total, "contribution"),
      h.span.class("muted").children(" in the last year"),
    ),
    h.div.class("contrib-scroll").children(
      h.div
        .class("contrib-chart")
        .attr("style", `--weeks: ${weeks.length}`)
        .children(
          h.div
            .class("contrib-months")
            .attr("aria-hidden", "true")
            .children(months),
          h.div
            .class("contrib-days")
            .attr("aria-hidden", "true")
            .children(
              h.span(""),
              h.span("Mon"),
              h.span(""),
              h.span("Wed"),
              h.span(""),
              h.span("Fri"),
              h.span(""),
            ),
          h.div
            .class("contrib-grid")
            .attrs({
              role: "img",
              "aria-label": `${plural(data.total, "contribution")} from ${longDate(new Date(start))} to ${longDate(new Date(end))}`,
            })
            .children(
              weeks.flatMap((week, column) =>
                week.map((date) => {
                  const day = date.toISOString().slice(0, 10);
                  const count = counts.get(day) ?? 0;
                  return h.span
                    .key(day)
                    .class("c", `l${level(count, busiest)}`)
                    .attrs({
                      title: `${count === 0 ? "No" : plural(count, "contribution")}${count === 0 ? " contributions" : ""} on ${longDate(date)}`,
                      style: `grid-column: ${column + 1}; grid-row: ${date.getUTCDay() + 1}`,
                    })
                    .children();
                }),
              ),
            ),
        ),
    ),
    h.div.class("contrib-foot").children(
      h.p
        .class("muted small")
        .children(
          [
            plural(commits, "commit"),
            plural(issues, "issue"),
            plural(pulls, "pull request"),
            plural(reviews, "review"),
          ].join(" · "),
        ),
      h.p
        .class("contrib-legend muted small")
        .attr("aria-hidden", "true")
        .children(
          "Less ",
          ...[0, 1, 2, 3, 4].map((n) =>
            h.span.key(String(n)).class("c", `l${n}`).children(),
          ),
          " More",
        ),
    ),
    data.repos.length === 0
      ? null
      : h.p.class("contrib-repos small").children(
          h.span.class("muted").children("Most active in "),
          ...data.repos.flatMap((repo, i) => [
            i === 0 ? "" : ", ",
            h.a
              .key(`${repo.owner}/${repo.name}`)
              .attr(
                "href",
                AppRoute.Repo.href({
                  params: { owner: repo.owner, name: repo.name },
                }),
              )
              .children(`${repo.owner}/${repo.name}`),
            h.span.class("muted").children(` (${repo.count})`),
          ]),
        ),
  );
}
