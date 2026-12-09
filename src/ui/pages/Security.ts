// A repository's secret scanning (docs/how-it-works.md, "Secret
// scanning"), for those who can push. A push that adds a credential is
// refused with a link here (`?allow=<fingerprint>`), where a writer can
// allow it, saying why. Admins also revoke allowances and turn scanning
// off or on (form posts, src/api/forms.ts). Below it, dependency alerts:
// advisories against the packages package-lock.json pins, which writers
// dismiss with a reason or scan for again.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetRepo,
  RepoDependencyAlerts,
  RepoSecretScanning,
} from "../api";
import { AppRoute } from "../routes";
import {
  failed,
  formError,
  loading,
  repoHeader,
  writeForm,
  writes,
} from "../views";

const DONE: Record<string, string> = {
  allowed: "Finding allowed. Push again.",
  revoked: "Allowance revoked: that finding is refused again.",
  on: "Secret scanning is on.",
  off: "Secret scanning is off.",
  scanned: "Dependencies scanned.",
  dismissed: "Alert dismissed.",
  reopened: "Alert reopened.",
};

const REASONS: readonly (readonly [string, string])[] = [
  ["not_used", "The vulnerable code is not used"],
  ["tolerable", "The risk is tolerable here"],
  ["no_fix", "No fixed version yet"],
  ["inaccurate", "The advisory is inaccurate"],
];

const SEVERITY_LABEL: Record<string, string> = {
  critical: "Critical",
  high: "High",
  moderate: "Moderate",
  low: "Low",
  unknown: "Unrated",
};

function advisoryUrl(id: string): string {
  return `https://osv.dev/vulnerability/${encodeURIComponent(id)}`;
}

const FINGERPRINT = /^[0-9a-f]{20}$/;
const MAX_REASON = 500;

export const SecurityPage = Html.component({
  name: "SecurityPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    allow: Schema.optional(Schema.String),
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
    scanning: {
      query: RepoSecretScanning,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    dependencies: {
      query: RepoDependencyAlerts,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Security · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.Security.href({
        params: { owner, name },
        search: {},
      });
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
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
      const asked =
        h.props.allow !== undefined && FINGERPRINT.test(h.props.allow)
          ? h.props.allow
          : null;
      return h.section(
        repoHeader(h, owner, name, "security", h.queries.repo),
        h.h2("Secret scanning"),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        AsyncResult.match(h.queries.scanning, {
          onInitial: () => loading(h, "secret scanning"),
          onFailure: (result) => failed(h, result, "secret scanning", here),
          onSuccess: ({ value }) => {
            const labelOf = (kind: string) =>
              value.detectors.find((detector) => detector.kind === kind)
                ?.label ?? "Credential";
            const already =
              asked !== null &&
              value.allowed.some((entry) => entry.fingerprint === asked);
            const allowForm =
              csrf === null
                ? null
                : writeForm(
                    h,
                    `${base}/security/allow`,
                    csrf,
                    asked === null
                      ? h.div(
                          h.label
                            .attr("for", "allow-fingerprint")
                            .children("Fingerprint"),
                          h.input.attrs({
                            id: "allow-fingerprint",
                            name: "fingerprint",
                            required: "",
                            pattern: "[0-9a-f]{20}",
                            autocomplete: "off",
                            spellcheck: "false",
                            "aria-describedby": "allow-fingerprint-hint",
                          }),
                          h.p
                            .id("allow-fingerprint-hint")
                            .class("muted")
                            .children(
                              "The 20 hex digits the refused push printed beside the finding.",
                            ),
                        )
                      : h.input.attrs({
                          type: "hidden",
                          name: "fingerprint",
                          value: asked,
                        }),
                    h.label
                      .attr("for", "allow-kind")
                      .children("What it is (optional)"),
                    h.select
                      .attrs({ id: "allow-kind", name: "kind" })
                      .children(
                        h.option.attr("value", "").children("Not saying"),
                        ...value.detectors.map((detector) =>
                          h.option
                            .key(detector.kind)
                            .attr("value", detector.kind)
                            .children(detector.label),
                        ),
                      ),
                    h.label
                      .attr("for", "allow-path")
                      .children("File (optional)"),
                    h.input.attrs({
                      id: "allow-path",
                      name: "path",
                      maxlength: "1024",
                      autocomplete: "off",
                      spellcheck: "false",
                    }),
                    h.label
                      .attr("for", "allow-reason")
                      .children("Why it is not a secret"),
                    h.textarea.attrs({
                      id: "allow-reason",
                      name: "reason",
                      required: "",
                      maxlength: String(MAX_REASON),
                      rows: "3",
                      placeholder:
                        "A test fixture; a key revoked on 2026-11-02; …",
                    }),
                    h.button
                      .class("primary")
                      .attr("type", "submit")
                      .children("Allow this finding"),
                  );
            return [
              value.enabled
                ? h.p.children(
                    "On. A push, an edit in the browser or an upload that adds a credential is refused, and nothing of the credential is kept but its fingerprint.",
                  )
                : h.p
                    .class("warning-banner")
                    .attr("role", "note")
                    .children(
                      `Off${value.disabledBy === undefined || value.disabledBy === "" ? "" : ` since ${(value.disabledAt ?? "").slice(0, 10)}, turned off by ${value.disabledBy}`}. Pushes that add credentials are accepted.`,
                    ),
              asked === null
                ? null
                : h.section
                    .class("security-allow")
                    .attr("aria-labelledby", "allow-heading")
                    .children(
                      h.h3.id("allow-heading").children("Allow a finding"),
                      h.p(
                        "Fingerprint ",
                        h.code(asked),
                        ". Allow it only if it is not a live secret: once allowed, pushes carrying it are accepted. If it is a real credential, revoke it where it was issued and take it out of the commits instead.",
                      ),
                      already
                        ? h.p
                            .attr("role", "status")
                            .children(
                              "This finding is allowed already: push again.",
                            )
                        : csrf === null
                          ? h.p
                              .class("muted")
                              .children(
                                "Only writers, with a session that writes, can allow it.",
                              )
                          : allowForm,
                    ),
              h.h3("Allowed findings"),
              value.allowed.length === 0
                ? h.p.class("muted").children("None.")
                : h.ul.class("list").children(
                    ...value.allowed.map((entry) =>
                      h.li.key(entry.fingerprint).children(
                        h.p(
                          h.strong(labelOf(entry.kind)),
                          entry.path === ""
                            ? null
                            : [" in ", h.code(entry.path)],
                          " · ",
                          h.code(entry.fingerprint),
                        ),
                        h.p(entry.reason),
                        h.p
                          .class("muted")
                          .children(
                            `Allowed by ${entry.by === "" ? "someone" : entry.by} on ${entry.at.slice(0, 10)}`,
                          ),
                        csrf !== null && value.admin
                          ? writeForm(
                              h,
                              `${base}/security/revoke`,
                              csrf,
                              h.input.attrs({
                                type: "hidden",
                                name: "fingerprint",
                                value: entry.fingerprint,
                              }),
                              h.button
                                .attrs({
                                  type: "submit",
                                  "aria-label": `Revoke ${entry.fingerprint}`,
                                })
                                .children("Revoke"),
                            )
                          : null,
                      ),
                    ),
                  ),
              asked === null && allowForm !== null
                ? h.details.children(
                    h.summary("Allow a finding by fingerprint…"),
                    allowForm,
                  )
                : null,
              h.h3("What it looks for"),
              h.ul.children(
                ...value.detectors.map((detector) =>
                  h.li.key(detector.kind).children(detector.label),
                ),
              ),
              h.p
                .class("muted")
                .children(
                  "Only lines a change adds are scanned. Matches that are plainly placeholders (mostly one character, or saying EXAMPLE) are passed over.",
                ),
              csrf !== null && value.admin
                ? h.details.class(value.enabled && "danger-zone").children(
                    h.summary(
                      value.enabled
                        ? "Turn secret scanning off…"
                        : "Turn secret scanning on…",
                    ),
                    h.p
                      .class("muted")
                      .children(
                        value.enabled
                          ? "With it off, pushes that add credentials are accepted. Allowing one finding is usually the better call."
                          : "Pushes and edits that add a credential no writer allowed will be refused again.",
                      ),
                    writeForm(
                      h,
                      `${base}/security/scanning`,
                      csrf,
                      h.input.attrs({
                        type: "hidden",
                        name: "enabled",
                        value: value.enabled ? "false" : "true",
                      }),
                      h.button
                        .class(value.enabled ? "danger" : "primary")
                        .attr("type", "submit")
                        .children(value.enabled ? "Turn off" : "Turn on"),
                    ),
                  )
                : null,
            ];
          },
        }),
        h.section
          .id("dependencies")
          .class("dependency-alerts")
          .attr("aria-labelledby", "dependencies-heading")
          .children(
            h.h2.id("dependencies-heading").children("Dependency alerts"),
            AsyncResult.match(h.queries.dependencies, {
              onInitial: () => loading(h, "dependency alerts"),
              onFailure: (result) =>
                failed(h, result, "dependency alerts", here),
              onSuccess: ({ value }) => {
                const scan = value.scan;
                const open = value.alerts.filter(
                  (alert) => alert.dismissed === undefined,
                );
                const dismissed = value.alerts.filter(
                  (alert) => alert.dismissed !== undefined,
                );
                const card = (
                  alert: (typeof value.alerts)[number],
                  index: number,
                ) => {
                  const slug = `${alert.dismissed === undefined ? "o" : "d"}${index}`;
                  return h.li.key(alert.key).children(
                    h.p.class("dependency-alert-head").children(
                      h.span
                        .class(`badge severity-${alert.severity}`)
                        .children(SEVERITY_LABEL[alert.severity] ?? "Unrated"),
                      " ",
                      h.code(`${alert.package}@${alert.version}`),
                      alert.dev === true
                        ? [" ", h.span.class("badge").children("dev")]
                        : null,
                      " · ",
                      h.a
                        .attrs({
                          href: advisoryUrl(alert.id),
                          rel: "noopener noreferrer external",
                          target: "_blank",
                        })
                        .children(alert.id),
                    ),
                    h.p(
                      alert.summary === ""
                        ? "No summary was fetched: see the advisory."
                        : alert.summary,
                    ),
                    h.p
                      .class("muted")
                      .children(
                        alert.fixed === undefined
                          ? "No fixed version is known."
                          : `Fixed in ${alert.fixed}: upgrade ${alert.package} to it or later.`,
                        (alert.aliases ?? []).length === 0
                          ? null
                          : ` Also known as ${(alert.aliases ?? []).join(", ")}.`,
                      ),
                    alert.dismissed === undefined
                      ? csrf === null
                        ? null
                        : h.details.children(
                            h.summary("Dismiss…"),
                            writeForm(
                              h,
                              `${base}/security/dependencies/dismiss`,
                              csrf,
                              h.input.attrs({
                                type: "hidden",
                                name: "alert",
                                value: alert.key,
                              }),
                              h.label
                                .attr("for", `dismiss-reason-${slug}`)
                                .children("Why"),
                              h.select
                                .attrs({
                                  id: `dismiss-reason-${slug}`,
                                  name: "reason",
                                  required: "",
                                })
                                .children(
                                  ...REASONS.map(([reason, label]) =>
                                    h.option
                                      .key(reason)
                                      .attr("value", reason)
                                      .children(label),
                                  ),
                                ),
                              h.label
                                .attr("for", `dismiss-comment-${slug}`)
                                .children("Comment (optional)"),
                              h.input.attrs({
                                id: `dismiss-comment-${slug}`,
                                name: "comment",
                                maxlength: "280",
                                autocomplete: "off",
                              }),
                              h.button
                                .attr("type", "submit")
                                .children("Dismiss alert"),
                            ),
                          )
                      : [
                          h.p
                            .class("muted")
                            .children(
                              `Dismissed by ${alert.dismissed.by === "" ? "someone" : alert.dismissed.by} on ${alert.dismissed.at.slice(0, 10)}: ${REASONS.find(([reason]) => reason === alert.dismissed?.reason)?.[1] ?? alert.dismissed.reason}.`,
                              alert.dismissed.comment === undefined
                                ? null
                                : ` “${alert.dismissed.comment}”`,
                            ),
                          csrf === null
                            ? null
                            : writeForm(
                                h,
                                `${base}/security/dependencies/reopen`,
                                csrf,
                                h.input.attrs({
                                  type: "hidden",
                                  name: "alert",
                                  value: alert.key,
                                }),
                                h.button
                                  .attrs({
                                    type: "submit",
                                    "aria-label": `Reopen ${alert.id} in ${alert.package}@${alert.version}`,
                                  })
                                  .children("Reopen"),
                              ),
                        ],
                  );
                };
                return [
                  scan?.error !== undefined
                    ? null
                    : h.p.children(
                        scan === null
                          ? `Not scanned yet. Pushes to the default branch scan ${value.path} against the OSV advisory database, and every scanned repository is checked again daily.`
                          : !scan.found
                            ? `No ${value.path} at the head of the default branch, so there is nothing to check. Only npm lockfiles are read for now.`
                            : `${scan.packages} package${scan.packages === 1 ? "" : "s"} in ${value.path} checked against the OSV advisory database on ${scan.scannedAt.slice(0, 16).replace("T", " ")} UTC.`,
                      ),
                  scan?.error === undefined
                    ? null
                    : h.p
                        .class("warning-banner")
                        .attr("role", "note")
                        .children(
                          `The last scan, on ${scan.scannedAt.slice(0, 16).replace("T", " ")} UTC, failed: ${scan.error}.${value.alerts.length > 0 ? " The alerts below are from the scan before it." : ""}`,
                        ),
                  scan === null ||
                  !scan.found ||
                  (scan.error !== undefined && value.alerts.length === 0)
                    ? null
                    : open.length === 0
                      ? h.p
                          .class("muted")
                          .children(
                            dismissed.length === 0
                              ? "No known vulnerabilities."
                              : "No open alerts.",
                          )
                      : h.ul
                          .class("list dependency-alert-list")
                          .children(...open.map(card)),
                  scan !== null && scan.omitted > 0
                    ? h.p
                        .class("muted")
                        .children(
                          `${scan.omitted} less severe alert${scan.omitted === 1 ? "" : "s"} not shown: fix those above first.`,
                        )
                    : null,
                  dismissed.length === 0
                    ? null
                    : h.details.children(
                        h.summary(`Dismissed (${dismissed.length})`),
                        h.ul
                          .class("list dependency-alert-list")
                          .children(...dismissed.map(card)),
                      ),
                  csrf === null
                    ? null
                    : writeForm(
                        h,
                        `${base}/security/dependencies/scan`,
                        csrf,
                        h.button.attr("type", "submit").children("Scan now"),
                      ),
                ];
              },
            }),
          ),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      RepoSecretScanning.layer,
      RepoDependencyAlerts.layer,
    ]),
  );
