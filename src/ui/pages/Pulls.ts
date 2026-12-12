// Pull requests: a repository's list, and one pull request with what
// stands between it and a merge, its reviews and threads. Signed in, the
// page has forms to review, merge, close or reopen it and to reply to or
// resolve a thread (src/api/forms.ts).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { describeBlocker, type Blocker } from "../../api/blocker";
import {
  CurrentSession,
  GetPull,
  GetRepo,
  ListBranches,
  GetMergeQueue,
  ListPulls,
  PullReviews,
  PullThreads,
  ItemTimeline,
  RepoTemplates,
} from "../api";
import type { MergeQueue, Pull, Thread } from "../domain";
import { checkList } from "./Checks";
import { AppRoute } from "../routes";
import {
  ciBadge,
  ciOff,
  date,
  failed,
  formError,
  loading,
  markdown,
  pager,
  pullTabs,
  writesLocked,
  repoHeader,
  reactionBar,
  stateBadge,
  draftBadge,
  draftCheckbox,
  descriptionField,
  writes,
  writeForm,
  lockBanner,
  lockForm,
  timelineItem,
  avatar,
  commentCard,
  importedNote,
  plural,
  sidebarSection,
  when,
  listToolbar,
  provenanceNote,
} from "../views";
import { SavedRepliesMenu } from "./SavedRepliesMenu";

const STATES = ["open", "merged", "closed", "all"] as const;

const METHOD_NAMES: Record<string, string> = {
  merge: "merge commit",
  squash: "squash",
  "fast-forward": "fast-forward",
};

// The longest title the API takes (MAX_PULL_TITLE in src/catalog/model.ts).
const MAX_PULL_TITLE = 256;

export const PullsPage = Html.component({
  name: "PullsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    state: Schema.Literals(STATES),
    before: Schema.optional(Schema.Number),
    error: Schema.optional(Schema.String),
    author: Schema.optional(Schema.String),
    base: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    // Only for a viewer the form is for: finding them costs storage reads.
    templates: {
      query: RepoTemplates,
      args: ({ props, queries }) =>
        writes(
          AsyncResult.isSuccess(queries.session) ? queries.session.value : null,
          AsyncResult.isSuccess(queries.repo)
            ? queries.repo.value.yourRole
            : undefined,
        )
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    // Only for a viewer the form is for: listing branches costs an
    // upstream call and a CI lookup per branch.
    branches: {
      query: ListBranches,
      args: ({ props, queries }) => {
        const session = AsyncResult.isSuccess(queries.session)
          ? queries.session.value
          : null;
        const role = AsyncResult.isSuccess(queries.repo)
          ? queries.repo.value.yourRole
          : undefined;
        return session !== null &&
          session.scope !== "read" &&
          (role === "write" || role === "admin")
          ? { owner: props.owner, name: props.name }
          : undefined;
      },
    },
    pulls: {
      query: ListPulls,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        state: props.state,
        before: props.before,
        author: props.author,
        base: props.base,
      }),
      dropPrevious: true,
    },
    // The open list's base branch (the default branch unless filtered):
    // its merge queue, if it has one.
    queue: {
      query: GetMergeQueue,
      args: ({ props, queries }) =>
        props.state !== "open"
          ? undefined
          : props.base !== undefined
            ? { owner: props.owner, name: props.name, branch: props.base }
            : AsyncResult.isSuccess(queries.repo)
              ? {
                  owner: props.owner,
                  name: props.name,
                  branch: queries.repo.value.defaultBranch,
                }
              : undefined,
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
      const { owner, name, state, before, author, base: wantedBase } = h.props;
      const filters = { author, base: wantedBase };
      const filtered = author !== undefined || wantedBase !== undefined;
      // The list with some filters changed, from its first page.
      const listHref = (
        change: Partial<typeof filters> & { state?: (typeof STATES)[number] },
      ) => {
        const next = { state, ...filters, ...change };
        return AppRoute.Pulls.href({
          params: { owner, name },
          search: {
            state: next.state === "open" ? undefined : next.state,
            author: next.author,
            base: next.base,
          },
        });
      };
      const here = (at: number | undefined) =>
        AppRoute.Pulls.href({
          params: { owner, name },
          search: {
            state: state === "open" ? undefined : state,
            before: at,
            ...filters,
          },
        });
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const branches = AsyncResult.isSuccess(h.queries.branches)
        ? h.queries.branches.value
        : null;
      // Opening a pull request takes write access and a session that
      // writes, and two branches to choose from.
      const branchOptions = (selected: string) =>
        (branches?.branches ?? []).map((branch) =>
          h.option
            .key(branch.name)
            .attrs({
              value: branch.name,
              ...(branch.name === selected ? { selected: "" } : {}),
            })
            .children(branch.name),
        );
      // Another branch as the head, and the default branch as the base,
      // or, when there is none, a branch other than the head.
      const firstOther =
        branches?.branches.find((branch) => !branch.default)?.name ?? "";
      const base =
        branches?.branches.find((branch) => branch.default)?.name ??
        branches?.branches.find((branch) => branch.name !== firstOther)?.name ??
        "";
      const newPull =
        session === null ||
        session.scope === "read" ||
        (role !== "write" && role !== "admin") ||
        branches === null ||
        branches.branches.length < 2
          ? null
          : h.details.class("new").children(
              h.summary.attr("data-hotkey", "c").children("New pull request"),
              writeForm(
                h,
                `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
                session.csrf,
                h.label.attr("for", "pull-head").children("Merge"),
                h.select
                  .attrs({ id: "pull-head", name: "head" })
                  .children(...branchOptions(firstOther)),
                h.label.attr("for", "pull-base").children("into"),
                h.select
                  .attrs({ id: "pull-base", name: "base" })
                  .children(...branchOptions(base)),
                h.label.attr("for", "pull-title").children("Title"),
                h.input.attrs({
                  id: "pull-title",
                  name: "title",
                  required: "",
                  maxlength: String(MAX_PULL_TITLE),
                }),
                ...descriptionField(
                  h,
                  "pull-body",
                  h.queries.templates,
                  "pull",
                ),
                draftCheckbox(h),
                h.button
                  .class("primary")
                  .attr("type", "submit")
                  .children("Open pull request"),
              ),
            );
      return h.section(
        repoHeader(h, owner, name, "pulls", h.queries.repo),
        formError(h, h.props.error),
        listToolbar(h, [], newPull),
        h.nav
          .class("filters")
          .attr("aria-label", "State")
          .children(
            STATES.map((s) =>
              h.a
                .key(s)
                .attr("href", listHref({ state: s }))
                .class("filter", s === state && "active")
                .attr("aria-current", s === state ? "page" : "false")
                .children(s),
            ),
          ),
        // A plain GET form: it works before the script loads.
        h.form
          .attrs({
            method: "get",
            action: AppRoute.Pulls.href({
              params: { owner, name },
              search: {},
            }),
          })
          .class("filter-form")
          .children(
            state === "open"
              ? null
              : h.input.attrs({ type: "hidden", name: "state", value: state }),
            h.div(
              h.label.attr("for", "filter-author").children("Author"),
              h.input.attrs({
                id: "filter-author",
                name: "author",
                value: author ?? "",
              }),
            ),
            h.div(
              h.label.attr("for", "filter-base").children("Base branch"),
              h.input.attrs({
                id: "filter-base",
                name: "base",
                value: wantedBase ?? "",
              }),
            ),
            h.button.attr("type", "submit").children("Filter"),
            filtered
              ? [
                  " ",
                  h.a
                    .attr(
                      "href",
                      listHref({ author: undefined, base: undefined }),
                    )
                    .children("Clear filters"),
                ]
              : null,
          ),
        queuePanel(h, owner, name, h.queries.queue),
        AsyncResult.match(h.queries.pulls, {
          onInitial: () => loading(h, "pull requests"),
          onFailure: (result) => failed(h, result, "repository", here(before)),
          onSuccess: ({ value }) => [
            value.pulls.length === 0
              ? h.p.class("muted").children(
                  // A filtered page reads a run of numbers: an empty one can
                  // still have older matches.
                  value.next !== null
                    ? "None in this range; older pages may have some."
                    : `No ${state === "all" ? "" : `${state} `}pull requests${filtered ? " match these filters" : ""}.`,
                )
              : h.ul.class("list").children(
                  value.pulls.map((pull) =>
                    h.li.key(String(pull.number)).children(
                      stateBadge(h, pull.state),
                      draftBadge(h, pull),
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
                          `#${pull.number} · ${pull.headRepo === undefined ? "" : `${pull.headRepo}:`}${pull.head} → `,
                          h.a
                            .attr("href", listHref({ base: pull.base }))
                            .children(pull.base),
                          ` · opened ${date(pull.createdAt)} by `,
                          h.a
                            .attr("href", listHref({ author: pull.author }))
                            .children(pull.author),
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
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      ListBranches.layer,
      GetMergeQueue.layer,
      ListPulls.layer,
      RepoTemplates.layer,
    ]),
  );

// Where a pull request with auto-merge on stands in its base's merge
// queue, in words; `queue` links the branch's queue.
function queueText<Node>(
  branch: string,
  state:
    | {
        readonly position?: number | undefined;
        readonly testing?: boolean | undefined;
      }
    | undefined,
  queue: () => Node,
): (string | Node)[] {
  if (state === undefined) return [];
  if (state.position === undefined)
    return [
      `Waiting to join `,
      queue(),
      ` for ${branch}: it joins once nothing blocks it.`,
    ];
  if (state.testing === true)
    return [
      `First in `,
      queue(),
      ` for ${branch}: CI is testing it on top of the branch, and it lands once that passes.`,
    ];
  return [`Number ${state.position} in `, queue(), ` for ${branch}.`];
}

// A branch's merge queue above the open list: who is being tested and
// who waits, in order. Nothing when the branch has no queue, or it could
// not be read (the list below still shows every pull request).
function queuePanel<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  result: AsyncResult.AsyncResult<typeof MergeQueue.Type, unknown>,
) {
  if (!AsyncResult.isSuccess(result) || !result.value.enabled) return null;
  const queue = result.value;
  return h.section
    .class("merge-queue")
    .attr("aria-label", `Merge queue for ${queue.branch}`)
    .children(
      h.h2(`Merge queue for ${queue.branch}`),
      queue.entries.length === 0
        ? h.p
            .class("muted")
            .children(
              "Empty. Turn on auto-merge for a pull request into this branch to add it once nothing blocks it.",
            )
        : h.ol.children(
            queue.entries.map((entry) =>
              h.li.key(String(entry.number)).children(
                h.a
                  .attr(
                    "href",
                    AppRoute.Pull.href({
                      params: { owner, name, number: entry.number },
                    }),
                  )
                  .children(entry.title),
                h.span
                  .class("muted")
                  .children(
                    ` #${entry.number} · `,
                    entry.state === "testing"
                      ? "testing on top of the branch"
                      : "waiting",
                    ` · added by ${entry.by}`,
                  ),
              ),
            ),
          ),
    );
}

// The stack a pull request is part of (docs/how-it-works.md, "Stacked
// pull requests"), top first, as a stack is drawn: what is stacked on it,
// itself, then what it is stacked on, down to the bottom, which merges
// first.
function stackStrip<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  pull: Pull,
) {
  const stack = pull.stack;
  if (stack === undefined) return null;
  const bottom = stack.below[0];
  const item = (
    entry: {
      readonly number: number;
      readonly title: string;
      readonly draft?: boolean | undefined;
    },
    current: boolean,
  ) =>
    h.li
      .key(String(entry.number))
      .class(current && "stack-current")
      .children(
        current
          ? h.span
              .attr("aria-current", "page")
              .children(
                h.strong(entry.title),
                " ",
                h.span.class("item-number").children(`#${entry.number}`),
              )
          : h.a
              .attr(
                "href",
                AppRoute.Pull.href({
                  params: { owner, name, number: entry.number },
                }),
              )
              .children(
                entry.title,
                " ",
                h.span.class("item-number").children(`#${entry.number}`),
              ),
        entry.draft === true
          ? h.span.class("badge", "state-draft").children("draft")
          : null,
      );
  const count = stack.below.length + 1 + stack.above.length;
  return h.nav
    .class("stack")
    .attr("aria-labelledby", "stack-heading")
    .children(
      h.h2.id("stack-heading").children(`Stack · ${count} pull requests`),
      h.ol.children(
        ...[...stack.above].reverse().map((entry) => item(entry, false)),
        item(pull, true),
        ...[...stack.below].reverse().map((entry) => item(entry, false)),
      ),
      h.p
        .class("muted")
        .children(
          "Merges from the bottom, into ",
          h.code((bottom ?? pull).base),
          ". When one merges with its branch deleted, those stacked on it move onto its base.",
        ),
    );
}

const VERDICTS: Record<string, string> = {
  approve: "approved",
  request_changes: "requested changes",
  comment: "commented",
};

// The form that applies the suggestions checked on the page (its
// checkboxes sit in each thread, joined to it by the form attribute).
const APPLY_FORM = "apply-suggestions";

// A suggestion the API can still apply: on a line of the head's side,
// and not yet applied (resolved threads included, as the API allows).
function applicable(thread: Thread): boolean {
  return (
    thread.suggestion !== undefined &&
    thread.path !== undefined &&
    thread.line !== undefined &&
    (thread.side ?? "new") === "new" &&
    thread.applied === undefined
  );
}

function threadView<Msg>(
  h: Html.H<Msg>,
  repo: { readonly owner: string; readonly name: string },
  base: string,
  csrf: string | null,
  mayResolve: boolean,
  thread: Thread,
  // The head commit when the viewer may apply suggestions, else null.
  applyHead: string | null = null,
  // The viewer, when their session writes: they edit their own comments.
  editor: string | null = null,
) {
  const edit = (href: string) => [
    " · ",
    h.a.attr("href", href).children("Edit"),
  ];
  const where =
    thread.path === undefined
      ? ""
      : ` on ${thread.path}${thread.line === undefined ? "" : `:${thread.line}`}`;
  return h.li
    .key(thread.id)
    .attr("id", `thread-${thread.id}`)
    .children(
      h.p
        .class("muted")
        .children(
          thread.resolved
            ? h.span.class("badge state-closed").children("resolved")
            : h.span.class("badge state-open").children("open"),
          ` ${thread.importedFrom?.author ?? thread.author}`,
          provenanceNote(h, thread.provenance),
          `${where} · ${date(thread.at)}`,
          thread.importedFrom === undefined
            ? null
            : [" · ", importedNote(h, thread.importedFrom, thread.author)],
          thread.severity === undefined ? "" : ` · ${thread.severity}`,
          editor === thread.author
            ? edit(`${base}/threads/${thread.id}/edit`)
            : null,
        ),
      markdown(h, thread.body, repo),
      thread.suggestion === undefined
        ? null
        : h.pre.class("suggestion").children(h.code(thread.suggestion)),
      thread.applied === undefined
        ? null
        : h.p
            .class("muted")
            .children(
              "Suggestion applied in ",
              h.code(thread.applied.commit.slice(0, 7)),
              ".",
            ),
      applyHead !== null && applicable(thread)
        ? h.p(
            h.label(
              h.input.attrs({
                type: "checkbox",
                name: "threads",
                value: thread.id,
                form: APPLY_FORM,
              }),
              " Include this suggestion in the commit",
            ),
            // Refused as outdated if its file changed since then.
            thread.commit === undefined || thread.commit === applyHead
              ? null
              : h.span
                  .class("muted")
                  .children(
                    " (written against ",
                    h.code(thread.commit.slice(0, 7)),
                    ")",
                  ),
          )
        : null,
      (thread.repliesOmitted ?? 0) === 0
        ? null
        : h.p
            .class("muted")
            .children(
              `${thread.repliesOmitted} earlier repl${thread.repliesOmitted === 1 ? "y is" : "ies are"} not shown.`,
            ),
      thread.replies.length === 0
        ? null
        : h.ol
            .class("comments replies")
            .children(
              thread.replies.map((reply) =>
                h.li
                  .key(reply.id)
                  .children(
                    h.p
                      .class("muted")
                      .children(
                        reply.author,
                        provenanceNote(h, reply.provenance),
                        ` · ${date(reply.at)}`,
                        editor === reply.author
                          ? edit(
                              `${base}/threads/${thread.id}/comments/${reply.id}/edit`,
                            )
                          : null,
                      ),
                    markdown(h, reply.body, repo),
                  ),
              ),
            ),
      csrf === null
        ? null
        : writeForm(
            h,
            `${base}/threads/${thread.id}/comments`,
            csrf,
            ...bodyField(h, `reply-${thread.id}`, "Reply (Markdown)"),
            h.button.class("primary").attr("type", "submit").children("Reply"),
          ),
      csrf === null || !mayResolve
        ? null
        : writeForm(
            h,
            `${base}/threads/${thread.id}/resolve`,
            csrf,
            h.input.attrs({
              type: "hidden",
              name: "resolved",
              value: thread.resolved ? "false" : "true",
            }),
            h.button
              .attr("type", "submit")
              .children(thread.resolved ? "Reopen thread" : "Resolve thread"),
          ),
    );
}

function bodyField<Msg>(h: Html.H<Msg>, id: string, label: string) {
  return [
    h.label.attr("for", id).children(label),
    h.textarea.attrs({ id, name: "body", rows: "4" }),
  ];
}

export const PullPage = Html.component({
  name: "PullPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Number,
    error: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    pull: {
      query: GetPull,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
    reviews: {
      query: PullReviews,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
    threads: {
      query: PullThreads,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
    timeline: {
      query: ItemTimeline,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        kind: "pulls" as const,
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
      const { owner, name, number } = h.props;
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`;
      const here = AppRoute.Pull.href({ params: { owner, name, number } });
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const pull = AsyncResult.isSuccess(h.queries.pull)
        ? h.queries.pull.value
        : null;
      const writer = role === "write" || role === "admin";
      // A locked conversation takes comments, reviews and reactions only
      // from writers.
      const lockedOut = pull?.locked !== undefined && !writer;
      const reactor =
        session !== null &&
        session.scope !== "read" &&
        !writesLocked(h.queries.repo) &&
        !lockedOut
          ? { login: session.login, csrf: session.csrf }
          : null;
      // Only what the API would accept: a read-scoped session writes
      // nothing; approving, requesting changes and merging take a writer,
      // and nobody approves their own pull request.
      const csrf =
        session === null ||
        session.scope === "read" ||
        writesLocked(h.queries.repo)
          ? null
          : session.csrf;
      const commentCsrf = lockedOut ? null : csrf;
      const isAuthor = session !== null && pull?.author === session.login;
      // An agent and its owner are one party: neither reviews the other.
      const sameParty =
        isAuthor ||
        (session !== null &&
          pull !== null &&
          (pull.authorOwner === session.login ||
            session.owner === pull.author));
      const mayChangeState = csrf !== null && (writer || isAuthor);

      const reviewForm =
        commentCsrf === null || pull === null || pull.state !== "open"
          ? null
          : h.details.class("review").children(
              h.summary("Review"),
              writeForm(
                h,
                `${base}/reviews`,
                commentCsrf,
                ...(pull.headSha === undefined || pull.headSha === null
                  ? []
                  : [
                      h.input.attrs({
                        type: "hidden",
                        name: "commit",
                        value: pull.headSha,
                      }),
                    ]),
                ...bodyField(h, "review", "Review (Markdown)"),
                SavedRepliesMenu(h, {
                  key: "saved-replies-review",
                  props: { target: "review" },
                }),
                h.button
                  .class("primary")
                  .attrs({ type: "submit", name: "verdict", value: "comment" })
                  .children("Comment"),
                ...(!writer || sameParty
                  ? []
                  : [
                      h.button
                        .attrs({
                          type: "submit",
                          name: "verdict",
                          value: "approve",
                        })
                        .children("Approve"),
                      h.button
                        .attrs({
                          type: "submit",
                          name: "verdict",
                          value: "request_changes",
                        })
                        .children("Request changes"),
                    ]),
              ),
            );

      // Who is asked to review it, and for the author or a writer, a form
      // to change that.
      const reviewersView =
        pull === null || pull.state !== "open"
          ? null
          : sidebarSection(
              h,
              "Reviewers",
              (pull.reviewers ?? []).length === 0 &&
                (pull.teamReviewers ?? []).length === 0
                ? h.p.class("muted").children("No reviews requested")
                : h.ul.class("people").children(
                    ...(pull.reviewers ?? []).map((login) =>
                      h.li
                        .key(login)
                        .children(
                          avatar(h, login),
                          h.a
                            .attr("href", `/${encodeURIComponent(login)}`)
                            .children(login),
                        ),
                    ),
                    ...(pull.teamReviewers ?? []).map((slug) =>
                      h.li.key(`team:${slug}`).children(
                        avatar(h, slug),
                        h.a
                          .attr(
                            "href",
                            AppRoute.OrgTeam.href({
                              params: { org: owner, team: slug },
                              search: {},
                            }),
                          )
                          .children(`${owner}/${slug}`),
                      ),
                    ),
                  ),
              !mayChangeState || csrf === null
                ? null
                : h.details.class("reviewers-form").children(
                    h.summary("Request reviewers"),
                    writeForm(
                      h,
                      `${base}/reviewers`,
                      csrf,
                      h.label
                        .attr("for", "reviewers")
                        .children(
                          "Logins or teams (org/team), separated by spaces or commas (empty to ask no one)",
                        ),
                      h.input.attrs({
                        id: "reviewers",
                        name: "reviewers",
                        autocomplete: "off",
                        value: [
                          ...(pull.reviewers ?? []),
                          ...(pull.teamReviewers ?? []).map(
                            (slug) => `${owner}/${slug}`,
                          ),
                        ].join(", "),
                      }),
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children("Save reviewers"),
                    ),
                  ),
            );

      // Behind its base: writers merge the base in, on a branch of this
      // repository (ore does not write a fork's).
      const updateForm =
        csrf === null ||
        !writer ||
        pull === null ||
        pull.state !== "open" ||
        pull.headRepo !== undefined ||
        typeof pull.headSha !== "string" ||
        (pull.behindBy ?? 0) === 0 ||
        // It could only be refused: files clash, or no shared history.
        pull.mergeable?.state === "conflict" ||
        pull.mergeBase === null
          ? null
          : writeForm(
              h,
              `${base}/update-branch`,
              csrf,
              h.p
                .class("muted")
                .children(
                  `${pull.base} has ${plural(pull.behindBy ?? 0, "commit")} ${pull.head} lacks.`,
                ),
              h.input.attrs({
                type: "hidden",
                name: "sha",
                value: pull.headSha,
              }),
              h.button.attr("type", "submit").children("Update branch"),
            );

      // A merge preview: CI on the merge commit of the head into the base
      // as both stand. Shown to readers; writers ask for a new one.
      const preview = pull?.state === "open" ? pull.preview : undefined;
      const previewStatus =
        preview === undefined
          ? null
          : preview.conflicts !== undefined
            ? `${plural(preview.conflicts.length, "file")} changed on both branches: ${preview.conflicts.slice(0, 5).join(", ")}${preview.conflicts.length > 5 ? ", …" : ""}`
            : preview.error !== undefined
              ? preview.error
              : preview.ci === undefined
                ? "CI has not reported on it yet"
                : `CI ${preview.ci.status}`;
      // A merge preview is a CI run: none without ore-ci.
      const previewView =
        pull === null || pull.state !== "open" || ciOff(h.queries.repo)
          ? null
          : h.div.class("preview").children(
              h.h3("Merge preview"),
              preview === undefined
                ? h.p
                    .class("muted")
                    .children(
                      `Test what merging into ${pull.base} would make, before anyone merges it.`,
                    )
                : h.p.children(
                    preview.ci !== undefined
                      ? ciBadge(h, preview.ci.status)
                      : null,
                    " ",
                    preview.ci?.id !== undefined && preview.ci.id !== null
                      ? h.a
                          .attr(
                            "href",
                            AppRoute.CiRun.href({
                              params: { owner, name, run: preview.ci.id },
                              search: {},
                            }),
                          )
                          .children(previewStatus ?? "")
                      : previewStatus,
                    h.span
                      .class("muted")
                      .children(
                        ` · asked by ${preview.by}${preview.stale ? " · stale: a branch moved since" : ""}`,
                      ),
                  ),
              csrf === null ||
                !writer ||
                // Standing: its files clash, or its run goes or passed.
                (preview !== undefined &&
                  !preview.stale &&
                  preview.error === undefined &&
                  (preview.conflicts !== undefined ||
                    ["queued", "running", "passed"].includes(
                      preview.ci?.status ?? "",
                    )))
                ? null
                : writeForm(
                    h,
                    `${base}/preview`,
                    csrf,
                    h.button
                      .attr("type", "submit")
                      .children(
                        preview === undefined ? "Test the merge" : "Test again",
                      ),
                  ),
            );

      const mergeForm =
        csrf === null ||
        !writer ||
        pull === null ||
        pull.state !== "open" ||
        pull.headSha === undefined ||
        pull.headSha === null
          ? null
          : writeForm(
              h,
              `${base}/merge`,
              csrf,
              h.input.attrs({
                type: "hidden",
                name: "sha",
                value: pull.headSha,
              }),
              h.select
                .attrs({ name: "method", "aria-label": "Merge method" })
                .children(
                  h.option.attr("value", "merge").children("Merge commit"),
                  h.option.attr("value", "squash").children("Squash"),
                  h.option
                    .attr("value", "fast-forward")
                    .children("Fast-forward"),
                ),
              // A fork's branch is not ore's to delete.
              ...(pull.headRepo === undefined
                ? [
                    h.label.class("check").children(
                      h.input.attrs({
                        type: "checkbox",
                        name: "deleteHeadBranch",
                      }),
                      " Delete the branch",
                    ),
                  ]
                : []),
              // A base with a merge queue takes pull requests only
              // through it: auto-merge adds this one.
              ...(pull.mergeQueue !== undefined
                ? pull.autoMerge !== undefined
                  ? []
                  : [
                      h.button
                        .class("primary")
                        .attrs({
                          type: "submit",
                          formaction: `${base}/auto-merge`,
                        })
                        .children("Add to merge queue"),
                    ]
                : [
                    h.button
                      .class("primary")
                      .attr("type", "submit")
                      .children("Merge"),
                    // While something blocks it: merge on its own once
                    // nothing does, with the method and branch choice
                    // above.
                    ...((pull.blockers ?? []).length === 0 ||
                    pull.autoMerge !== undefined
                      ? []
                      : [
                          h.button
                            .attrs({
                              type: "submit",
                              formaction: `${base}/auto-merge`,
                            })
                            .children("Merge when ready"),
                        ]),
                  ]),
            );

      const autoMergeView =
        pull === null || pull.state !== "open" || pull.autoMerge === undefined
          ? null
          : h.div.class("auto-merge").children(
              h.p(
                ...queueText(pull.base, pull.mergeQueue, () =>
                  h.a
                    .attr(
                      "href",
                      AppRoute.Pulls.href({
                        params: { owner, name },
                        search: { base: pull.base },
                      }),
                    )
                    .children("the merge queue"),
                ),
                pull.mergeQueue === undefined
                  ? [
                      h.strong("Auto-merge is on: "),
                      `it merges (${METHOD_NAMES[pull.autoMerge.method] ?? pull.autoMerge.method}) once nothing blocks it, as ${pull.autoMerge.by}.`,
                    ]
                  : ` It merges (${METHOD_NAMES[pull.autoMerge.method] ?? pull.autoMerge.method}) as ${pull.autoMerge.by}.`,
              ),
              csrf === null || !writer
                ? null
                : writeForm(
                    h,
                    `${base}/auto-merge/disable`,
                    csrf,
                    h.button
                      .attr("type", "submit")
                      .children(
                        pull.mergeQueue === undefined
                          ? "Turn off"
                          : "Remove from the queue",
                      ),
                  ),
            );

      const stateForm =
        !mayChangeState ||
        csrf === null ||
        pull === null ||
        pull.state === "merged"
          ? null
          : writeForm(
              h,
              `${base}/state`,
              csrf,
              h.input.attrs({
                type: "hidden",
                name: "state",
                value: pull.state === "open" ? "closed" : "open",
              }),
              h.button
                .attr("type", "submit")
                .children(
                  pull.state === "open" ? "Close pull request" : "Reopen",
                ),
            );

      // Mark it ready for review, or turn it back into a draft.
      const draftForm =
        !mayChangeState ||
        csrf === null ||
        pull === null ||
        pull.state !== "open"
          ? null
          : writeForm(
              h,
              `${base}/draft`,
              csrf,
              h.input.attrs({
                type: "hidden",
                name: "draft",
                value: pull.draft === true ? "false" : "true",
              }),
              h.button
                .attr("type", "submit")
                .children(
                  pull.draft === true ? "Ready for review" : "Convert to draft",
                ),
            );

      // Changes to the pull request itself, in the sidebar.
      const sideActions = [
        draftForm,
        stateForm,
        csrf === null ? null : lockForm(h, `${base}/lock`, csrf, writer, pull),
      ].filter((each) => each !== null);
      return h.section(
        repoHeader(h, owner, name, "pulls", h.queries.repo),
        pullTabs(h, owner, name, number, "conversation"),
        formError(h, h.props.error),
        AsyncResult.match(h.queries.pull, {
          onInitial: () => loading(h, "pull request"),
          onFailure: (result) => failed(h, result, "pull request", here),
          onSuccess: ({ value: pull }) =>
            h.header
              .class("item-header")
              .children(
                h.h2(
                  pull.title,
                  " ",
                  h.span.class("item-number").children(`#${pull.number}`),
                ),
                h.p
                  .class("item-meta")
                  .children(
                    stateBadge(h, pull.state),
                    draftBadge(h, pull),
                    " ",
                    h.strong(pull.author),
                    provenanceNote(h, pull.provenance),
                    " wants to merge ",
                    pull.commits === undefined
                      ? ""
                      : `${plural(pull.commits, "commit")} `,
                    "from ",
                    h.code(
                      pull.headRepo === undefined
                        ? pull.head
                        : `${pull.headRepo}:${pull.head}`,
                    ),
                    " into ",
                    h.code(pull.base),
                    " · opened ",
                    when(h, pull.createdAt),
                    pull.importedFrom?.state === "open"
                      ? " · still open on GitHub when it was imported, so closed here"
                      : "",
                  ),
              ),
        }),
        pull === null ? null : stackStrip(h, owner, name, pull),
        h.div.class("conversation").children(
          h.div.class("conversation-main").children(
            pull === null
              ? null
              : [
                  lockBanner(h, pull),
                  commentCard(
                    h,
                    {
                      author: pull.author,
                      at: pull.createdAt,
                      verb: "opened",
                      ...(pull.provenance !== undefined
                        ? { provenance: pull.provenance }
                        : {}),
                      ...(pull.importedFrom !== undefined
                        ? { imported: pull.importedFrom }
                        : {}),
                      badge: h.span.class("role-badge").children("Author"),
                      tools:
                        mayChangeState && !lockedOut
                          ? [
                              h.a
                                .attr(
                                  "href",
                                  AppRoute.PullEdit.href({
                                    params: { owner, name, number },
                                    search: {},
                                  }),
                                )
                                .children("Edit"),
                            ]
                          : [],
                    },
                    pull.body.trim() === ""
                      ? h.p.class("muted").children("No description provided.")
                      : markdown(h, pull.body, { owner, name }),
                    reactionBar(
                      h,
                      pull.reactions,
                      reactor,
                      `${base}/reactions`,
                    ),
                  ),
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
                            ? h.p
                                .class("ok")
                                .children("Nothing blocks this merge.")
                            : h.ul.children(
                                (pull.blockers ?? []).map((blocker, i) =>
                                  h.li
                                    .key(String(i))
                                    .children(
                                      describeBlocker(blocker as Blocker),
                                    ),
                                ),
                              ),
                          updateForm,
                          previewView,
                          autoMergeView,
                          mergeForm,
                        ),
                  typeof pull.headSha === "string"
                    ? checkList(
                        h,
                        owner,
                        name,
                        pull.headSha,
                        pull.checks ?? [],
                        pull.state === "open"
                          ? (pull.requirements?.checks ?? [])
                          : [],
                        pull.ci?.id ?? null,
                      )
                    : null,
                ],
            AsyncResult.match(h.queries.reviews, {
              onInitial: () => null,
              onFailure: (result) => failed(h, result, "reviews", here),
              onSuccess: ({ value }) => {
                // Only each author's latest approval or request for changes
                // counts (src/api/blockers.ts): the one worth dismissing.
                const counting = new Map<string, string>();
                for (const review of value.reviews)
                  if (review.verdict !== "comment")
                    counting.set(review.author, review.id);
                const latest = new Set(counting.values());
                return value.reviews.length === 0
                  ? null
                  : [
                      h.h3("Reviews"),
                      h.ol.class("comments").children(
                        value.reviews.map((review) =>
                          h.li
                            .key(review.id)
                            .attr("id", `review-${review.id}`)
                            .children(
                              h.p
                                .class("muted")
                                .children(
                                  review.author,
                                  provenanceNote(h, review.provenance),
                                  ` ${VERDICTS[review.verdict] ?? review.verdict} · ${date(review.at)}`,
                                  review.dismissal === undefined ? "" : " · ",
                                  review.dismissal === undefined
                                    ? null
                                    : h.span
                                        .class("badge state-closed")
                                        .children("dismissed"),
                                ),
                              markdown(h, review.body, { owner, name }),
                              review.dismissal === undefined
                                ? null
                                : h.p
                                    .class("muted")
                                    .children(
                                      `Dismissed by ${review.dismissal.by} on ${date(review.dismissal.at)}: ${review.dismissal.reason}`,
                                    ),
                              // Admins dismiss an approval or a request for
                              // changes that should no longer count.
                              csrf === null ||
                                role !== "admin" ||
                                review.dismissal !== undefined ||
                                review.verdict === "comment" ||
                                !latest.has(review.id) ||
                                pull?.state !== "open"
                                ? null
                                : h.details.children(
                                    h.summary("Dismiss"),
                                    writeForm(
                                      h,
                                      `${base}/reviews/${review.id}/dismiss`,
                                      csrf,
                                      h.label
                                        .attr("for", `dismiss-${review.id}`)
                                        .children("Reason (up to 1 KiB)"),
                                      h.input.attrs({
                                        id: `dismiss-${review.id}`,
                                        name: "reason",
                                        required: "",
                                        maxlength: "1024",
                                      }),
                                      h.button
                                        .attr("type", "submit")
                                        .children("Dismiss review"),
                                    ),
                                  ),
                            ),
                        ),
                      ),
                    ];
              },
            }),
            AsyncResult.match(h.queries.threads, {
              onInitial: () => null,
              onFailure: (result) => failed(h, result, "threads", here),
              onSuccess: ({ value }) =>
                value.threads.length === 0
                  ? null
                  : [
                      h.h3.attr("id", "threads").children("Threads"),
                      // Writers commit suggestions to the head branch while
                      // the pull request is open, as the API allows.
                      // Not on a fork's branch, which ore does not write.
                      csrf !== null &&
                      writer &&
                      pull?.state === "open" &&
                      pull.headRepo === undefined &&
                      typeof pull.headSha === "string" &&
                      value.threads.some(applicable)
                        ? h.form
                            .attrs({
                              id: APPLY_FORM,
                              method: "post",
                              action: `${base}/suggestions`,
                            })
                            .class("write")
                            .children(
                              h.input.attrs({
                                type: "hidden",
                                name: "csrf",
                                value: csrf,
                              }),
                              h.p
                                .class("muted")
                                .children(
                                  "Check the suggestions below to commit them to the head branch as one commit; their threads are resolved.",
                                ),
                              h.label
                                .attr("for", "apply-message")
                                .children("Commit message (optional)"),
                              h.input.attrs({
                                id: "apply-message",
                                name: "message",
                                autocomplete: "off",
                              }),
                              h.button
                                .class("primary")
                                .attr("type", "submit")
                                .children("Apply checked suggestions"),
                            )
                        : null,
                      h.ol
                        .class("comments threads")
                        .children(
                          value.threads.map((thread) =>
                            threadView(
                              h,
                              { owner, name },
                              base,
                              commentCsrf,
                              writer ||
                                isAuthor ||
                                (session !== null &&
                                  thread.author === session.login),
                              thread,
                              csrf !== null &&
                                writer &&
                                pull?.state === "open" &&
                                pull.headRepo === undefined &&
                                typeof pull.headSha === "string"
                                ? pull.headSha
                                : null,
                              commentCsrf !== null && session !== null
                                ? session.login
                                : null,
                            ),
                          ),
                        ),
                    ],
            }),
            AsyncResult.isSuccess(h.queries.timeline) &&
              h.queries.timeline.value.events.length > 0
              ? [
                  h.h3.attr("id", "history").children("History"),
                  h.ol
                    .class("comments timeline")
                    .children(
                      h.queries.timeline.value.events.map((entry, i) =>
                        timelineItem(h, entry, { owner, name }, `event-${i}`),
                      ),
                    ),
                ]
              : null,
            reviewForm,
          ),
          h.aside
            .class("sidebar")
            .children(
              reviewersView,
              sideActions.length === 0
                ? null
                : sidebarSection(
                    h,
                    "Actions",
                    h.div.class("sidebar-actions").children(...sideActions),
                  ),
            ),
        ),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      GetPull.layer,
      PullReviews.layer,
      PullThreads.layer,
      ItemTimeline.layer,
    ]),
  );
