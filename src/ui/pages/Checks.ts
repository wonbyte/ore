// Checks on a commit: the list a pull request shows for its head, and one
// posted check's page with its summary and annotations. ore's own CI
// (ore/ci) has no page of its own here: it links to the CI tab.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetCheck, GetRepo } from "../api";
import type { CheckSummary } from "../domain";
import { AppRoute } from "../routes";
import { administers, failed, loading, markdown, repoHeader } from "../views";

const ORE_CI = "ore/ci";

function when(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

// A check's outcome: its conclusion once completed, else its status.
export function checkBadge<Msg>(
  h: Html.H<Msg>,
  check: { status: string; conclusion?: string | undefined },
): View.Content<Msg> {
  const outcome =
    check.status === "completed" && check.conclusion !== undefined
      ? check.conclusion
      : check.status;
  return h.span
    .class("badge", `check-${outcome}`)
    .children(outcome.replace("_", " "));
}

// ore's CI links to its run when one started, else to the CI tab.
function checkHref(
  owner: string,
  name: string,
  sha: string,
  id: string,
  ciRun: string | null,
): string {
  if (id === ORE_CI)
    return ciRun === null
      ? AppRoute.CiRuns.href({ params: { owner, name }, search: {} })
      : AppRoute.CiRun.href({
          params: { owner, name, run: ciRun },
          search: {},
        });
  const [checkOwner = "", checkName = ""] = id.split("/");
  return AppRoute.Check.href({
    params: { owner, name, sha, checkOwner, checkName },
  });
}

// The checks on a commit, with those the rules require and that have not
// been posted listed as missing.
export function checkList<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  sha: string,
  checks: readonly CheckSummary[],
  required: readonly string[],
  // The head's ore/ci run, when one started.
  ciRun: string | null,
): View.Content<Msg> | null {
  const missing = required.filter(
    (id) => !checks.some((check) => check.id === id),
  );
  if (checks.length === 0 && missing.length === 0) return null;
  return h.div.class("checks").children(
    h.h3("Checks"),
    h.ul.class("list").children(
      checks.map((check) =>
        h.li
          .key(check.id)
          .children(
            checkBadge(h, check),
            " ",
            h.a
              .attr("href", checkHref(owner, name, sha, check.id, ciRun))
              .children(check.id),
            !required.includes(check.id)
              ? null
              : check.counted === false
                ? h.span
                    .class("muted")
                    .children(
                      " · required, but does not count: its poster can no longer write",
                    )
                : h.span.class("muted").children(" · required"),
          ),
      ),
      missing.map((id) =>
        h.li
          .key(`missing:${id}`)
          .children(
            h.span.class("badge").children("expected"),
            " ",
            h.code(id),
            h.span.class("muted").children(" · required, not posted yet"),
          ),
      ),
    ),
  );
}

export const CheckPage = Html.component({
  name: "CheckPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    sha: Schema.String,
    checkOwner: Schema.String,
    checkName: Schema.String,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    check: {
      query: GetCheck,
      args: ({ props }) => props,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(
        `${props.checkOwner}/${props.checkName} · ${props.sha.slice(0, 7)} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h) => {
      const { owner, name, checkOwner, checkName } = h.props;
      const here = AppRoute.Check.href({ params: h.props });
      return h.section(
        repoHeader(h, owner, name, "code", administers(h.queries.repo)),
        AsyncResult.match(h.queries.check, {
          onInitial: () => loading(h, "check"),
          onFailure: (result) => failed(h, result, "check", here),
          onSuccess: ({ value: check }) =>
            h.article(
              h.h2(`${checkOwner}/${checkName} `, checkBadge(h, check)),
              h.p.class("muted").children(
                "On ",
                h.a
                  .attr(
                    "href",
                    AppRoute.Commits.href({
                      params: { owner, name },
                      search: { ref: check.sha },
                    }),
                  )
                  .children(h.code(check.sha.slice(0, 7))),
                check.by === undefined ? "" : ` · posted by ${check.by}`,
                check.startedAt === undefined
                  ? null
                  : [
                      " · started ",
                      h.time
                        .attr("datetime", check.startedAt)
                        .children(when(check.startedAt)),
                    ],
                check.completedAt === undefined
                  ? null
                  : [
                      " · completed ",
                      h.time
                        .attr("datetime", check.completedAt)
                        .children(when(check.completedAt)),
                    ],
              ),
              check.title === undefined ? null : h.h3(check.title),
              check.summary === undefined ? null : markdown(h, check.summary),
              // The API takes https URLs only; anything else is not linked.
              check.detailsUrl === undefined ||
                !check.detailsUrl.startsWith("https://")
                ? null
                : h.p(
                    h.a
                      .attrs({
                        href: check.detailsUrl,
                        rel: "external nofollow noopener noreferrer",
                      })
                      .children("Details"),
                  ),
              check.id !== ORE_CI
                ? null
                : h.p(
                    "ore's own CI: see its runs on the ",
                    h.a
                      .attr(
                        "href",
                        AppRoute.CiRuns.href({
                          params: { owner, name },
                          search: {},
                        }),
                      )
                      .children("CI tab"),
                    ".",
                  ),
              (check.annotations ?? []).length === 0
                ? null
                : [
                    h.h3(`Annotations (${(check.annotations ?? []).length})`),
                    h.ul.class("list").children(
                      (check.annotations ?? []).map((annotation, i) =>
                        h.li.key(String(i)).children(
                          h.p(
                            h.span
                              .class(
                                "badge",
                                annotation.level === "failure" &&
                                  "check-failure",
                              )
                              .children(annotation.level),
                            " ",
                            h.a
                              .attr(
                                "href",
                                AppRoute.Blob.href({
                                  params: { owner, name },
                                  search: {
                                    ref: check.sha,
                                    path: annotation.path,
                                  },
                                }),
                              )
                              .children(
                                h.code(
                                  `${annotation.path}:${annotation.line}${annotation.endLine === undefined || annotation.endLine === annotation.line ? "" : `-${annotation.endLine}`}`,
                                ),
                              ),
                            annotation.title === undefined
                              ? null
                              : [" ", h.strong(annotation.title)],
                          ),
                          h.p(annotation.message),
                        ),
                      ),
                    ),
                  ],
            ),
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetCheck.layer]));
