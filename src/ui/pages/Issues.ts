// Issues: a repository's list, and one issue with its comments. Signed
// in, the list has a form to open an issue and an issue has forms to
// comment and to close or reopen it (src/api/forms.ts).

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetIssue,
  GetRepo,
  IssueComments,
  ItemTimeline,
  ListIssues,
  ListPinnedIssues,
  RepoLabels,
  RepoMilestones,
  RepoTemplates,
} from "../api";
import type { Comment, Issue } from "../domain";
import { AppRoute } from "../routes";
import {
  failed,
  formError,
  loading,
  markdown,
  pager,
  writesLocked,
  repoHeader,
  lockBanner,
  lockForm,
  reactionBar,
  stateBadge,
  descriptionField,
  avatar,
  commentCard,
  plural,
  sidebarSection,
  when,
  writeForm,
  writes,
  interleave,
  timelineItem,
  listToolbar,
  provenanceNote,
} from "../views";
import { MAX_LABEL_DESCRIPTION, MAX_LABEL_NAME } from "../../catalog/limits";
import { SavedRepliesMenu } from "./SavedRepliesMenu";

// The longest title the API takes (MAX_ISSUE_TITLE in src/catalog/model.ts).
const MAX_TITLE = 256;

function bodyField<Msg>(h: Html.H<Msg>, id: string, label: string) {
  return [
    h.label.attr("for", id).children(label),
    h.textarea.attrs({ id, name: "body", rows: "6" }),
  ];
}

const STATES = ["open", "closed", "all"] as const;

// The longest label name and description the API takes (src/catalog/model.ts).

// Each label links to the list filtered by it.
function labels<Msg>(
  h: Html.H<Msg>,
  issue: Issue,
  filterHref?: (label: string) => string,
) {
  return issue.labels.map((label) =>
    (filterHref === undefined
      ? h.span
      : h.a.attr("href", filterHref(label.name))
    )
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

// The pinned issues as cards above the list; nothing while loading, when
// none is pinned, or when they cannot be read (the list says why).
function pinnedList<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  pinned: AsyncResult.AsyncResult<
    { readonly issues: readonly Issue[] },
    unknown
  >,
): View.Content<Msg> | null {
  if (!AsyncResult.isSuccess(pinned) || pinned.value.issues.length === 0)
    return null;
  return h.section
    .class("pinned")
    .attr("aria-label", "Pinned issues")
    .children(
      h.h2("Pinned"),
      h.ul.children(
        pinned.value.issues.map((issue) =>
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
            h.p
              .class("muted")
              .children(
                `#${issue.number} · ${plural(issue.comments, "comment")}`,
              ),
          ),
        ),
      ),
    );
}

// Where a transferred issue went (a banner) or came from (a note).
function transferNotes<Msg>(
  h: Html.H<Msg>,
  issue: Issue,
): View.Content<Msg> | null {
  const link = (place: {
    readonly owner: string;
    readonly name: string;
    readonly number: number;
  }) =>
    h.a
      .attr(
        "href",
        AppRoute.Issue.href({
          params: {
            owner: place.owner,
            name: place.name,
            number: place.number,
          },
        }),
      )
      .children(`${place.owner}/${place.name}#${place.number}`);
  if (issue.transferred === true)
    return h.p
      .class("locked-banner")
      .attr("role", "status")
      .children(
        ...(issue.transferredTo === undefined
          ? ["This issue was moved to another repository."]
          : ["This issue was moved to ", link(issue.transferredTo), "."]),
      );
  if (issue.transferredFrom !== undefined)
    return h.p
      .class("muted")
      .children("Transferred from ", link(issue.transferredFrom), ".");
  return null;
}

// Whether the list page shows the pinned issues.
function showsPinned(props: {
  readonly state: string;
  readonly before?: number | undefined;
  readonly labels?: string | undefined;
  readonly assignee?: string | undefined;
  readonly author?: string | undefined;
  readonly milestone?: string | undefined;
}): boolean {
  return (
    props.before === undefined &&
    props.state !== "closed" &&
    props.labels === undefined &&
    props.assignee === undefined &&
    props.author === undefined &&
    props.milestone === undefined
  );
}

// Pin or unpin an issue: writers only.
function pinForm<Msg>(
  h: Html.H<Msg>,
  action: string,
  csrf: string,
  writer: boolean,
  pinned: boolean | null,
): View.Content<Msg> | null {
  if (!writer || pinned === null) return null;
  return writeForm(
    h,
    action,
    csrf,
    h.input.attrs({
      type: "hidden",
      name: "pinned",
      value: pinned ? "0" : "1",
    }),
    h.button
      .attr("type", "submit")
      .children(pinned ? "Unpin issue" : "Pin issue"),
  );
}

export const IssuesPage = Html.component({
  name: "IssuesPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    state: Schema.Literals(STATES),
    before: Schema.optional(Schema.Number),
    error: Schema.optional(Schema.String),
    labels: Schema.optional(Schema.String),
    assignee: Schema.optional(Schema.String),
    author: Schema.optional(Schema.String),
    milestone: Schema.optional(Schema.String),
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
        AsyncResult.isSuccess(queries.session) &&
        queries.session.value !== null &&
        queries.session.value.scope !== "read" &&
        !writesLocked(queries.repo)
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    // Only where the cards are shown: the first page of the open (or
    // all) issues, unfiltered.
    pinned: {
      query: ListPinnedIssues,
      args: ({ props }) =>
        showsPinned(props)
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    issues: {
      query: ListIssues,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        state: props.state,
        before: props.before,
        labels: props.labels,
        assignee: props.assignee,
        author: props.author,
        milestone: props.milestone,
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
      const {
        owner,
        name,
        state,
        before,
        labels: wanted,
        assignee,
        author,
        milestone,
      } = h.props;
      const filters = { labels: wanted, assignee, author, milestone };
      const filtered =
        wanted !== undefined ||
        assignee !== undefined ||
        author !== undefined ||
        milestone !== undefined;
      // The list with some filters changed, from its first page.
      const listHref = (
        change: Partial<typeof filters> & { state?: (typeof STATES)[number] },
      ) => {
        const next = { state, ...filters, ...change };
        return AppRoute.Issues.href({
          params: { owner, name },
          search: {
            state: next.state === "open" ? undefined : next.state,
            labels: next.labels,
            assignee: next.assignee,
            author: next.author,
            milestone: next.milestone,
          },
        });
      };
      const here = (at: number | undefined) =>
        AppRoute.Issues.href({
          params: { owner, name },
          search: {
            state: state === "open" ? undefined : state,
            before: at,
            ...filters,
          },
        });
      const newIssue = AsyncResult.match(h.queries.session, {
        onInitial: () => null,
        onFailure: () => null,
        onSuccess: ({ value: session }) =>
          // A read-scoped session cannot write: no form it would lose.
          session === null ||
          session.scope === "read" ||
          writesLocked(h.queries.repo)
            ? null
            : h.details.class("new").children(
                h.summary.attr("data-hotkey", "c").children("New issue"),
                writeForm(
                  h,
                  `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`,
                  session.csrf,
                  h.label.attr("for", "title").children("Title"),
                  h.input.attrs({
                    id: "title",
                    name: "title",
                    required: "",
                    maxlength: String(MAX_TITLE),
                  }),
                  ...descriptionField(h, "body", h.queries.templates, "issue"),
                  h.button
                    .class("primary")
                    .attr("type", "submit")
                    .children("Open issue"),
                ),
              ),
      });
      const listSession = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const listRole = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const newLabel =
        listSession === null || !writes(listSession, listRole)
          ? null
          : h.details.class("new secondary").children(
              h.summary("New label"),
              writeForm(
                h,
                `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/labels`,
                listSession.csrf,
                h.label.attr("for", "label-name").children("Name"),
                h.input.attrs({
                  id: "label-name",
                  name: "name",
                  required: "",
                  maxlength: String(MAX_LABEL_NAME),
                }),
                h.label
                  .attr("for", "label-description")
                  .children("Description (optional)"),
                h.input.attrs({
                  id: "label-description",
                  name: "description",
                  maxlength: String(MAX_LABEL_DESCRIPTION),
                }),
                h.input.attrs({
                  type: "color",
                  name: "color",
                  value: "#888888",
                  "aria-label": "Colour",
                }),
                h.button
                  .class("primary")
                  .attr("type", "submit")
                  .children("Create label"),
              ),
            );
      return h.section(
        repoHeader(h, owner, name, "issues", h.queries.repo),
        formError(h, h.props.error),
        listToolbar(
          h,
          [
            {
              href: AppRoute.Labels.href({
                params: { owner, name },
                search: {},
              }),
              text: "Labels",
            },
            {
              href: AppRoute.Milestones.href({
                params: { owner, name },
                search: {},
              }),
              text: "Milestones",
            },
          ],
          newLabel,
          newIssue,
        ),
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
            action: AppRoute.Issues.href({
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
              h.label.attr("for", "filter-labels").children("Labels"),
              h.input.attrs({
                id: "filter-labels",
                name: "labels",
                value: wanted ?? "",
                placeholder: "bug, docs",
              }),
            ),
            h.div(
              h.label.attr("for", "filter-assignee").children("Assignee"),
              h.input.attrs({
                id: "filter-assignee",
                name: "assignee",
                value: assignee ?? "",
              }),
            ),
            h.div(
              h.label.attr("for", "filter-author").children("Author"),
              h.input.attrs({
                id: "filter-author",
                name: "author",
                value: author ?? "",
              }),
            ),
            h.div(
              h.label.attr("for", "filter-milestone").children("Milestone"),
              h.input.attrs({
                id: "filter-milestone",
                name: "milestone",
                value: milestone ?? "",
              }),
            ),
            h.button.attr("type", "submit").children("Filter"),
            filtered
              ? [
                  " ",
                  h.a
                    .attr(
                      "href",
                      listHref({
                        labels: undefined,
                        assignee: undefined,
                        author: undefined,
                        milestone: undefined,
                      }),
                    )
                    .children("Clear filters"),
                ]
              : null,
          ),
        // Pinned issues head the first page of the unfiltered list.
        showsPinned(h.props)
          ? pinnedList(h, owner, name, h.queries.pinned)
          : null,
        AsyncResult.match(h.queries.issues, {
          onInitial: () => loading(h, "issues"),
          onFailure: (result) => failed(h, result, "repository", here(before)),
          onSuccess: ({ value }) => [
            value.issues.length === 0
              ? h.p.class("muted").children(
                  // A filtered page reads a run of numbers: an empty one can
                  // still have older matches.
                  value.next !== null
                    ? "None in this range; older pages may have some."
                    : `No ${state === "all" ? "" : `${state} `}issues${filtered ? " match these filters" : ""}.`,
                )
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
                      // A label narrows the filter by one more.
                      ...labels(h, issue, (label) =>
                        listHref({
                          labels:
                            wanted === undefined
                              ? label
                              : wanted
                                    .toLowerCase()
                                    .split(",")
                                    .includes(label.toLowerCase())
                                ? wanted
                                : `${wanted},${label}`,
                        }),
                      ),
                      h.p.class("muted").children(
                        `#${issue.number} opened `,
                        when(h, issue.createdAt),
                        " by ",
                        h.a
                          .attr("href", listHref({ author: issue.author }))
                          .children(issue.author),
                        ...(issue.milestone == null
                          ? []
                          : [
                              " · ",
                              h.a
                                .attr(
                                  "href",
                                  listHref({
                                    milestone: issue.milestone.title,
                                  }),
                                )
                                .children(issue.milestone.title),
                            ]),
                        issue.comments > 0
                          ? ` · ${plural(issue.comments, "comment")}`
                          : "",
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
      ListIssues.layer,
      ListPinnedIssues.layer,
      RepoTemplates.layer,
    ]),
  );

export const IssuePage = Html.component({
  name: "IssuePage",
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
    issue: {
      query: GetIssue,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
    // Only for a viewer who may set one.
    milestones: {
      query: RepoMilestones,
      args: ({ props, queries }) =>
        writes(
          AsyncResult.isSuccess(queries.session) ? queries.session.value : null,
          AsyncResult.isSuccess(queries.repo)
            ? queries.repo.value.yourRole
            : undefined,
        )
          ? { owner: props.owner, name: props.name, state: "all" }
          : undefined,
    },
    // Only for a viewer who may set them.
    labels: {
      query: RepoLabels,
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
    comments: {
      query: IssueComments,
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
        kind: "issues" as const,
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
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const issue = AsyncResult.isSuccess(h.queries.issue)
        ? h.queries.issue.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      // Only what the API would accept: a read-scoped session writes
      // nothing, and only the author or a writer closes or reopens.
      // An issue moved to another repository takes no writes either.
      const archived =
        writesLocked(h.queries.repo) || issue?.transferred === true;
      // Who may react: anyone signed in who may write anything.
      // A locked issue takes comments and reactions from writers only.
      const writer = session !== null && writes(session, role);
      const lockedOut = issue?.locked !== undefined && !writer;
      const reactor =
        session !== null && session.scope !== "read" && !archived && !lockedOut
          ? { login: session.login, csrf: session.csrf }
          : null;
      const mayChange =
        session !== null &&
        !archived &&
        issue !== null &&
        (issue.author === session.login ||
          role === "write" ||
          role === "admin");
      const issueState = issue?.state ?? null;
      // Whether this issue is pinned, once the repository is known.
      const pinnedState = AsyncResult.isSuccess(h.queries.repo)
        ? (h.queries.repo.value.pinnedIssues ?? []).includes(number)
        : null;
      const writable =
        session !== null &&
        session.scope !== "read" &&
        issueState !== null &&
        !archived;
      // Closing and reopening: the author or a writer. Beside the comment
      // box the buttons submit its form to the state route, so what was
      // typed is posted first; with no box (locked out) they have a form
      // of their own.
      const stateButtons =
        !writable || !mayChange || session === null
          ? null
          : (() => {
              const via = lockedOut
                ? {}
                : { form: "new-comment", formaction: `${base}/state` };
              return issueState === "open"
                ? [
                    h.button
                      .key("completed")
                      .attrs({
                        type: "submit",
                        name: "reason",
                        value: "completed",
                        ...via,
                      })
                      .children("Close as completed"),
                    h.button
                      .key("not_planned")
                      .attrs({
                        type: "submit",
                        name: "reason",
                        value: "not_planned",
                        ...via,
                      })
                      .children("Close as not planned"),
                  ]
                : [
                    h.button
                      .key("reopen")
                      .attrs({
                        type: "submit",
                        name: "state",
                        value: "open",
                        ...via,
                      })
                      .children("Reopen issue"),
                  ];
            })();
      const stateForm =
        stateButtons === null || session === null
          ? null
          : lockedOut
            ? writeForm(h, `${base}/state`, session.csrf, ...stateButtons)
            : stateButtons;
      // The box at the end of the conversation.
      const commentBox =
        !writable || session === null
          ? null
          : h.div.class("comment-box").children(
              avatar(h, session.login),
              h.div.class("comment-box-body").children(
                lockedOut
                  ? h.p
                      .class("muted")
                      .children(
                        "This conversation is locked: only collaborators with write access can comment.",
                      )
                  : h.form
                      .attrs({
                        id: "new-comment",
                        method: "post",
                        action: `${base}/comments`,
                        class: "write",
                      })
                      .children(
                        h.input.attrs({
                          type: "hidden",
                          name: "csrf",
                          value: session.csrf,
                        }),
                        ...bodyField(h, "comment", "Add a comment"),
                      ),
                // One row under the box: the hint at the left, then
                // closing or reopening beside the comment button (it
                // submits the form above through its form attribute;
                // forms may not nest).
                h.div.class("comment-box-footer").children(
                  lockedOut
                    ? null
                    : h.div.class("comment-box-tools").children(
                        SavedRepliesMenu(h, {
                          key: "saved-replies-comment",
                          props: { target: "comment" },
                        }),
                        h.p
                          .class("form-hint")
                          .children(
                            "Markdown is supported: @mention people and link #issues.",
                          ),
                      ),
                  h.div.class("comment-box-actions").children(
                    stateForm,
                    lockedOut
                      ? null
                      : h.button
                          .class("primary")
                          .attrs({
                            type: "submit",
                            form: "new-comment",
                          })
                          .children("Comment"),
                  ),
                ),
              ),
            );
      // Writers' tools, in the sidebar.
      const actions =
        !writable || session === null || !writer
          ? null
          : sidebarSection(
              h,
              "Actions",
              h.div.class("sidebar-actions").children(
                pinForm(h, `${base}/pin`, session.csrf, writer, pinnedState),
                lockForm(h, `${base}/lock`, session.csrf, writer, issue),
                h.details.class("triage").children(
                  h.summary("Transfer issue"),
                  writeForm(
                    h,
                    `${base}/transfer`,
                    session.csrf,
                    h.label
                      .attr("for", "transfer-repo")
                      .children(`Move to another repository of ${owner}`),
                    h.input.attrs({
                      id: "transfer-repo",
                      name: "repo",
                      required: "",
                      placeholder: "repository name",
                    }),
                    h.button.attr("type", "submit").children("Transfer"),
                  ),
                ),
              ),
            );
      const repoLabels = AsyncResult.isSuccess(h.queries.labels)
        ? h.queries.labels.value.labels
        : null;
      const repoMilestones = AsyncResult.isSuccess(h.queries.milestones)
        ? h.queries.milestones.value.milestones
        : null;
      // The labels and assignees the page shows go with the form, so the
      // server applies only what was changed. Without the label list
      // (loading or failed), only assignees are offered.
      const triage =
        session === null || issue === null || !writes(session, role)
          ? null
          : h.details.class("triage").children(
              h.summary("Edit details"),
              writeForm(
                h,
                `${base}/labels`,
                session.csrf,
                ...(repoLabels === null
                  ? []
                  : repoLabels.length === 0
                    ? [h.p.class("muted").children("No labels yet.")]
                    : repoLabels.flatMap((label) => {
                        const on = issue.labels.some(
                          (l) => l.name === label.name,
                        );
                        return [
                          h.label
                            .key(label.name)
                            .class("check")
                            .children(
                              h.input.attrs({
                                type: "checkbox",
                                name: "label",
                                value: label.name,
                                ...(on ? { checked: "" } : {}),
                              }),
                              ` ${label.name}`,
                            ),
                          ...(on
                            ? [
                                h.input.key(`shown-${label.name}`).attrs({
                                  type: "hidden",
                                  name: "shownLabel",
                                  value: label.name,
                                }),
                              ]
                            : []),
                        ];
                      })),
                h.input.attrs({
                  type: "hidden",
                  name: "shownAssignees",
                  value: issue.assignees.join(", "),
                }),
                // Open milestones, and the issue's own even if closed.
                ...(repoMilestones === null
                  ? []
                  : [
                      h.input.attrs({
                        type: "hidden",
                        name: "shownMilestone",
                        value: issue.milestone?.title ?? "",
                      }),
                      h.label.attr("for", "milestone").children("Milestone"),
                      h.select
                        .attrs({ id: "milestone", name: "milestone" })
                        .children(
                          h.option.attr("value", "").children("None"),
                          ...repoMilestones
                            .filter(
                              (m) =>
                                m.state === "open" ||
                                m.id === issue.milestone?.id,
                            )
                            .map((m) =>
                              h.option
                                .key(m.id)
                                .attrs({
                                  value: m.title,
                                  ...(m.id === issue.milestone?.id
                                    ? { selected: "" }
                                    : {}),
                                })
                                .children(m.title),
                            ),
                        ),
                    ]),
                h.label
                  .attr("for", "assignees")
                  .children("Assignees (logins, separated by commas)"),
                h.input.attrs({
                  id: "assignees",
                  name: "assignees",
                  value: issue.assignees.join(", "),
                }),
                h.button
                  .class("primary")
                  .attr("type", "submit")
                  .children("Save"),
              ),
            );
      const commentItem = (comment: Comment) =>
        h.li
          .key(comment.id)
          .attr("id", `comment-${comment.id}`)
          .children(
            commentCard(
              h,
              {
                author: comment.author,
                at: comment.createdAt,
                ...(comment.provenance !== undefined
                  ? { provenance: comment.provenance }
                  : {}),
                ...(comment.importedFrom !== undefined
                  ? { imported: comment.importedFrom }
                  : {}),
                // Imported texts compare their GitHub authors (ore's
                // author of record is the importer on each).
                badge:
                  issue !== null &&
                  (comment.importedFrom?.author ?? comment.author) ===
                    (issue.importedFrom?.author ?? issue.author) &&
                  (comment.importedFrom === undefined) ===
                    (issue.importedFrom === undefined)
                    ? h.span.class("role-badge").children("Author")
                    : null,
                tools:
                  session !== null &&
                  session.scope !== "read" &&
                  !archived &&
                  !lockedOut &&
                  comment.author === session.login
                    ? [
                        h.a
                          .attr(
                            "href",
                            AppRoute.IssueCommentEdit.href({
                              params: {
                                owner,
                                name,
                                number,
                                comment: comment.id,
                              },
                              search: {},
                            }),
                          )
                          .children("Edit"),
                      ]
                    : [],
              },
              markdown(h, comment.body, { owner, name }),
              reactionBar(
                h,
                comment.reactions,
                reactor,
                `${base}/reactions`,
                comment.id,
              ),
            ),
          );
      // What the sidebar says of the labels, assignees and milestone.
      const details =
        issue === null
          ? null
          : [
              sidebarSection(
                h,
                "Labels",
                issue.labels.length === 0
                  ? h.p.class("muted").children("None yet")
                  : h.div.class("label-list").children(...labels(h, issue)),
              ),
              sidebarSection(
                h,
                "Assignees",
                issue.assignees.length === 0
                  ? h.p.class("muted").children("No one assigned")
                  : h.ul
                      .class("people")
                      .children(
                        issue.assignees.map((login) =>
                          h.li
                            .key(login)
                            .children(
                              avatar(h, login),
                              h.a
                                .attr("href", `/${encodeURIComponent(login)}`)
                                .children(login),
                            ),
                        ),
                      ),
              ),
              sidebarSection(
                h,
                "Milestone",
                issue.milestone == null
                  ? h.p.class("muted").children("No milestone")
                  : h.p(
                      h.a
                        .attr(
                          "href",
                          AppRoute.Issues.href({
                            params: { owner, name },
                            search: {
                              state: "all",
                              milestone: issue.milestone.title,
                            },
                          }),
                        )
                        .children(issue.milestone.title),
                      issue.milestone.state === "closed" ? " (closed)" : "",
                    ),
              ),
              triage === null
                ? null
                : h.div.class("sidebar-section").children(triage),
            ];
      return h.section(
        repoHeader(h, owner, name, "issues", h.queries.repo),
        formError(h, h.props.error),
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
            h.header.class("item-header").children(
              h.h2(
                issue.title,
                " ",
                h.span.class("item-number").children(`#${issue.number}`),
              ),
              h.p.class("item-meta").children(
                stateBadge(h, issue.state),
                " ",
                h.strong(issue.author),
                provenanceNote(h, issue.provenance),
                " opened this issue ",
                when(h, issue.createdAt),
                ` · ${plural(issue.comments, "comment")}`,
                issue.closedByPull === undefined ? "" : " · closed by ",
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
            ),
        }),
        h.div.class("conversation").children(
          h.div.class("conversation-main").children(
            issue === null
              ? null
              : [
                  transferNotes(h, issue),
                  lockBanner(h, issue),
                  commentCard(
                    h,
                    {
                      author: issue.author,
                      at: issue.createdAt,
                      verb: "opened",
                      ...(issue.provenance !== undefined
                        ? { provenance: issue.provenance }
                        : {}),
                      ...(issue.importedFrom !== undefined
                        ? { imported: issue.importedFrom }
                        : {}),
                      badge: h.span.class("role-badge").children("Author"),
                      tools:
                        mayChange &&
                        !lockedOut &&
                        session !== null &&
                        session.scope !== "read"
                          ? [
                              h.a
                                .attr(
                                  "href",
                                  AppRoute.IssueEdit.href({
                                    params: { owner, name, number },
                                    search: {},
                                  }),
                                )
                                .children("Edit"),
                            ]
                          : [],
                    },
                    issue.body.trim() === ""
                      ? h.p.class("muted").children("No description provided.")
                      : markdown(h, issue.body, { owner, name }),
                    reactionBar(
                      h,
                      issue.reactions,
                      reactor,
                      `${base}/reactions`,
                    ),
                  ),
                ],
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
                  .class("conversation-items")
                  .children(
                    interleave(
                      value.comments,
                      AsyncResult.isSuccess(h.queries.timeline)
                        ? h.queries.timeline.value.events
                        : [],
                      value.next !== null,
                    ).map((item) =>
                      item.kind === "event"
                        ? timelineItem(h, item.entry, { owner, name }, item.key)
                        : commentItem(item.comment),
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

            commentBox,
          ),
          h.aside.class("sidebar").children(details, actions),
        ),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      GetIssue.layer,
      RepoLabels.layer,
      RepoMilestones.layer,
      IssueComments.layer,
      ItemTimeline.layer,
    ]),
  );
