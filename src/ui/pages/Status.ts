// ore's status: each part it depends on, checked live, and how backups
// stand (src/status.ts). Public, linked from every page's footer.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetStatus } from "../api";
import type { StatusReport } from "../domain";
import { AppRoute } from "../routes";
import { ago, failed, loading } from "../views";

type State = StatusReport["state"] | StatusReport["backups"]["state"];

const LABEL: Record<State, string> = {
  operational: "Operational",
  degraded: "Degraded",
  down: "Down",
  pending: "Pending",
};

const HEADLINE: Record<StatusReport["state"], string> = {
  operational: "All systems operational",
  degraded: "Some systems are degraded",
  down: "Some systems are down",
};

function badge(h: Html.H<never>, state: State) {
  return h.span
    .class("status-badge", `status-${state}`)
    .children(
      h.span.class("status-dot").attr("aria-hidden", "true"),
      LABEL[state],
    );
}

function backupsLine(backups: StatusReport["backups"]): string {
  if (backups.lastDrillAt === null)
    return "Snapshots are taken after each day's first push and before a delete. The first restore drill has not run yet.";
  const checked = backups.checked ?? 0;
  const failures = backups.failures ?? 0;
  const drill =
    checked === 0
      ? "no snapshots to restore yet"
      : failures === 0
        ? `${checked} of ${checked} snapshots restored and verified`
        : `${failures} of ${checked} snapshots failed to restore`;
  return `Last restore drill ${ago(backups.lastDrillAt)}: ${drill}. ${backups.snapshots ?? 0} snapshots kept.`;
}

export const StatusPage = Html.component({
  name: "StatusPage",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
  queries: { status: { query: GetStatus, args: () => ({}) } },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Status")],
    view: (h) =>
      h.section.class("status-page").children(
        h.h1("Status"),
        AsyncResult.match(h.queries.status, {
          onInitial: () => loading(h, "status"),
          onFailure: (result) =>
            failed(h, result, "status", AppRoute.Status.href()),
          onSuccess: ({ value }) => [
            h.div
              .class("status-banner", `status-${value.state}`)
              .attr("role", "status")
              .children(
                h.span.class("status-dot").attr("aria-hidden", "true"),
                h.strong(HEADLINE[value.state]),
                h.span
                  .class("muted small")
                  .children(`Checked ${ago(value.checkedAt)}`),
              ),
            h.ul.class("list status-parts").children(
              value.parts.map((part) =>
                h.li
                  .key(part.id)
                  .children(
                    h.div
                      .class("status-part")
                      .children(
                        h.strong(part.name),
                        h.p.class("muted small").children(part.description),
                      ),
                    h.div
                      .class("status-reading")
                      .children(
                        part.ms === null || part.id === "web"
                          ? null
                          : h.span
                              .class("muted small")
                              .children(`${part.ms} ms`),
                        badge(h, part.state),
                      ),
                  ),
              ),
              h.li
                .key("backups")
                .children(
                  h.div
                    .class("status-part")
                    .children(
                      h.strong("Backups"),
                      h.p
                        .class("muted small")
                        .children(backupsLine(value.backups)),
                    ),
                  h.div
                    .class("status-reading")
                    .children(badge(h, value.backups.state)),
                ),
            ),
            h.p
              .class("muted small")
              .children(
                "Checked live, at most every 30 seconds. ",
                h.a
                  .attr("href", AppRoute.Status.href())
                  .children("Check again"),
                " · ",
                h.a.attr("href", "/api/status").children("As JSON"),
              ),
          ],
        }),
      ),
  })
  .pipe(Component.provide([GetStatus.layer]));
