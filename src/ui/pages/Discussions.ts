// A repository's discussions (src/api/discussions.ts): the list by
// category, starting one, a discussion with its threads of comments and
// replies, its answer and upvotes, and its editor. Every change is a form
// post (src/api/forms.ts); an opening post being written is kept in the
// tab's session storage, so a refused one comes back with its text.

import { Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  DISCUSSION_CATEGORIES,
  type DiscussionCategory,
  MAX_DISCUSSION_TITLE,
} from "../../catalog/limits";
import {
  CurrentSession,
  GetDiscussion,
  GetDiscussionComments,
  GetRepo,
  ListDiscussions,
} from "../api";
import type {
  Discussion,
  DiscussionReply,
  DiscussionThread,
  Discussions,
} from "../domain";
import { AppRoute } from "../routes";
import {
  avatar,
  commentCard,
  failed,
  formError,
  listToolbar,
  loading,
  lockBanner,
  lockForm,
  markdown,
  pager,
  plural,
  repoHeader,
  sidebarSection,
  when,
  writeForm,
  writes,
} from "../views";
import { draftStore, EditorText } from "./FileEdit";
import { SavedRepliesMenu } from "./SavedRepliesMenu";

type Params = { readonly owner: string; readonly name: string };
type Session = {
  readonly csrf: string;
  readonly scope: string;
  readonly login: string;
};

// Each category: its name and what it is for.
export const CATEGORIES: Record<
  DiscussionCategory,
  { readonly label: string; readonly about: string }
> = {
  general: { label: "General", about: "Chat about anything and everything." },
  "q-a": {
    label: "Q&A",
    about: "Ask the community for help; the best reply is marked the answer.",
  },
  ideas: { label: "Ideas", about: "Share ideas for new features." },
  announcements: {
    label: "Announcements",
    about: "Updates from the maintainers (only writers post here).",
  },
};

function categoryOf(value: string): DiscussionCategory {
  return (DISCUSSION_CATEGORIES as readonly string[]).includes(value)
    ? (value as DiscussionCategory)
    : "general";
}

function categoryBadge<Msg>(h: Html.H<Msg>, category: string) {
  const known = categoryOf(category);
  return h.span
    .class("badge", "category", `category-${known}`)
    .children(CATEGORIES[known].label);
}

function sessionOf(
  session: AsyncResult.AsyncResult<Session | null, unknown>,
): Session | null {
  return AsyncResult.isSuccess(session) ? session.value : null;
}

type RepoInfo = {
  readonly archived?: unknown;
  readonly yourRole?: string | undefined;
};

// Who may take part: signed in with a token that writes, in a repository
// that is not archived (reading is what the page needs already).
function participates(
  session: Session | null,
  repo: AsyncResult.AsyncResult<RepoInfo, unknown>,
): boolean {
  return (
    session !== null &&
    session.scope !== "read" &&
    AsyncResult.isSuccess(repo) &&
    repo.value.archived === undefined
  );
}

function isWriter(
  session: Session | null,
  repo: AsyncResult.AsyncResult<RepoInfo, unknown>,
): boolean {
  return (
    AsyncResult.isSuccess(repo) &&
    repo.value.archived === undefined &&
    writes(session, repo.value.yourRole)
  );
}

function discussionHref(
  params: Params,
  number: number,
  after?: string | null,
  thread?: string,
) {
  return AppRoute.Discussion.href({
    params: { ...params, number },
    search: { after: after ?? undefined, thread },
  });
}

function base(params: Params): string {
  return `/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.name)}/discussions`;
}

// Where the opening post being written is kept in this tab: cleared once
// a discussion is shown, so a later refusal never brings back an older
// text.
function draftKey(params: Params, number: number | null): string {
  return `ore-discussion-draft:${params.owner}/${params.name}:${number ?? "new"}`;
}

const ClearDiscussionDrafts = Mount.make(
  "ClearDiscussionDrafts",
  { args: { keys: Schema.Array(Schema.String) } },
  (_node: unknown, { keys }) =>
    Effect.sync(() => {
      try {
        const store = draftStore();
        for (const key of keys)
          for (const field of ["title", "body"])
            store?.removeItem(`${key}:${field}`);
      } catch {
        // Storage may be unavailable: nothing was kept.
      }
    }),
);

function kept(key: string, text: string, restore: boolean) {
  return EditorText({ text, key, restore }).pipe(
    Mount.map(() => Component.noop),
  );
}

// The category radios of a new or edited discussion; announcements only
// for writers.
function categoryPicker<Msg>(
  h: Html.H<Msg>,
  chosen: DiscussionCategory,
  writer: boolean,
): View.Content<Msg> {
  return h.fieldset.class("category-picker").children(
    h.legend("Category"),
    DISCUSSION_CATEGORIES.map((category) => {
      const closed = category === "announcements" && !writer;
      return h.label
        .key(category)
        .class("category-choice", closed && "disabled")
        .children(
          h.input.attrs({
            type: "radio",
            name: "category",
            value: category,
            checked: category === chosen ? "" : undefined,
            disabled: closed ? "" : undefined,
            required: "",
          }),
          h.span
            .class("category-choice-text")
            .children(
              h.strong(CATEGORIES[category].label),
              h.span.class("muted").children(CATEGORIES[category].about),
            ),
        );
    }),
  );
}

// ---- the list ----------------------------------------------------------------

function discussionRow<Msg>(
  h: Html.H<Msg>,
  params: Params,
  discussion: Discussions["discussions"][number],
): View.Content<Msg> {
  return h.li
    .key(String(discussion.number))
    .class("discussion-row")
    .children(
      h.span
        .class("vote-count")
        .attr("title", plural(discussion.upvotes, "upvote"))
        .children(
          h.strong(String(discussion.upvotes)),
          h.span.class("muted").children("votes"),
        ),
      h.div
        .class("discussion-row-main")
        .children(
          h.p
            .class("discussion-row-title")
            .children(
              h.a
                .attr("href", discussionHref(params, discussion.number))
                .children(h.strong(discussion.title)),
              " ",
              categoryBadge(h, discussion.category),
              discussion.answer === undefined
                ? null
                : h.span.class("badge", "state-answered").children("Answered"),
              discussion.closed === undefined
                ? null
                : h.span.class("badge", "state-closed").children("closed"),
            ),
          h.p
            .class("muted")
            .children(
              `#${discussion.number} · ${discussion.author} started `,
              when(h, discussion.createdAt),
            ),
        ),
      h.span
        .class("discussion-row-comments", "muted")
        .attr("title", plural(discussion.comments, "comment"))
        .children(String(discussion.comments)),
    );
}

export const DiscussionsPage = Html.component({
  name: "DiscussionsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    category: Schema.optional(Schema.String),
    state: Schema.optional(Schema.String),
    answered: Schema.optional(Schema.String),
    before: Schema.optional(Schema.Number),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    list: {
      query: ListDiscussions,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        category: props.category,
        state: props.state,
        answered: props.answered,
        before: props.before,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Discussions · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const params = { owner: h.props.owner, name: h.props.name };
      const filters = {
        category: h.props.category as DiscussionCategory | undefined,
        state: h.props.state as "open" | "closed" | undefined,
        answered: h.props.answered as "true" | "false" | undefined,
      };
      const href = (change: Partial<typeof filters>, before?: number) =>
        AppRoute.Discussions.href({
          params,
          search: { ...filters, ...change, before },
        });
      const here = href({}, h.props.before);
      const session = sessionOf(h.queries.session);
      const canStart = participates(session, h.queries.repo);
      const newHref = AppRoute.DiscussionNew.href({
        params,
        search: { category: filters.category },
      });
      const filterLink = (
        label: string,
        change: Partial<typeof filters>,
        active: boolean,
      ) =>
        h.a
          .key(label)
          .class("filter", active && "active")
          .attr("aria-current", active ? "page" : "false")
          .attr("href", href(change))
          .children(label);
      return h.section(
        repoHeader(h, params.owner, params.name, "discussions", h.queries.repo),
        h.div.class("discussions-layout").children(
          h.nav
            .class("discussion-categories")
            .attr("aria-label", "Categories")
            .children(
              h.h3("Categories"),
              h.ul.children(
                h.li.key("all").children(
                  h.a
                    .class(filters.category === undefined && "active")
                    .attr(
                      "aria-current",
                      filters.category === undefined ? "page" : "false",
                    )
                    .attr("href", href({ category: undefined }))
                    .children("All discussions"),
                ),
                DISCUSSION_CATEGORIES.map((category) =>
                  h.li.key(category).children(
                    h.a
                      .class(filters.category === category && "active")
                      .attr(
                        "aria-current",
                        filters.category === category ? "page" : "false",
                      )
                      .attr(
                        "href",
                        href({
                          category,
                          answered:
                            category === "q-a" ? filters.answered : undefined,
                        }),
                      )
                      .children(CATEGORIES[category].label),
                  ),
                ),
              ),
            ),
          h.div.class("discussions-main").children(
            listToolbar(
              h,
              [],
              canStart
                ? h.a
                    .class("button", "primary")
                    .attr("href", newHref)
                    .children("New discussion")
                : null,
            ),
            h.nav
              .class("filters")
              .attr("aria-label", "Filter")
              .children(
                filterLink(
                  "All",
                  { state: undefined, answered: undefined },
                  filters.state === undefined && filters.answered === undefined,
                ),
                filterLink(
                  "Open",
                  { state: "open", answered: undefined },
                  filters.state === "open",
                ),
                filterLink(
                  "Closed",
                  { state: "closed", answered: undefined },
                  filters.state === "closed",
                ),
                ...(filters.category === "q-a" || filters.category === undefined
                  ? [
                      filterLink(
                        "Unanswered",
                        { answered: "false", state: undefined },
                        filters.answered === "false",
                      ),
                      filterLink(
                        "Answered",
                        { answered: "true", state: undefined },
                        filters.answered === "true",
                      ),
                    ]
                  : []),
              ),
            AsyncResult.match(h.queries.list, {
              onInitial: () => loading(h, "discussions"),
              onFailure: (result) => failed(h, result, "repository", here),
              onSuccess: ({ value }) =>
                value.discussions.length === 0
                  ? h.div
                      .class("blank-slate")
                      .children(
                        h.h2(
                          filters.category === undefined &&
                            filters.state === undefined &&
                            filters.answered === undefined &&
                            h.props.before === undefined
                            ? "Start the conversation"
                            : "No discussions match",
                        ),
                        h.p
                          .class("muted")
                          .children(
                            value.next !== null
                              ? "None on this page match the filter; older discussions may."
                              : "Discussions are for questions, ideas and news: conversations that are not work to track.",
                          ),
                        canStart
                          ? h.a
                              .class("button", "primary")
                              .attr("href", newHref)
                              .children("New discussion")
                          : null,
                        value.next !== null || h.props.before !== undefined
                          ? pager(h, h.props.before, value.next, (before) =>
                              href({}, before),
                            )
                          : null,
                      )
                  : h.div(
                      h.ul
                        .class("list", "discussion-list")
                        .children(
                          value.discussions.map((discussion) =>
                            discussionRow(h, params, discussion),
                          ),
                        ),
                      pager(h, h.props.before, value.next, (before) =>
                        href({}, before),
                      ),
                    ),
            }),
          ),
        ),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      ListDiscussions.layer,
    ]),
  );

// ---- a new or edited discussion -----------------------------------------------

const DiscussionFormMessage = UiSchema.TaggedEnum({
  Edited: { value: Schema.String },
});

export const DiscussionFormPage = Html.component({
  name: "DiscussionFormPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    // The discussion edited; absent for a new one.
    number: Schema.optional(Schema.Number),
    category: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
  }),
  // The text being written; null until typed in, when the saved text
  // shows.
  model: Schema.NullOr(Schema.String),
  message: DiscussionFormMessage,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    discussion: {
      query: GetDiscussion,
      args: ({ props }) =>
        props.number === undefined
          ? undefined
          : { owner: props.owner, name: props.name, number: props.number },
    },
  },
})
  .make({
    init: () => null,
    update: {
      Edited: (_$, { value }) => value,
    },
    head: ({ props }) => [
      Head.title(
        `${props.number === undefined ? "New discussion" : `Edit discussion #${props.number}`} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h, draft) => {
      const params = { owner: h.props.owner, name: h.props.name };
      const editing = h.props.number;
      const here =
        editing === undefined
          ? AppRoute.DiscussionNew.href({
              params,
              search: {
                category: h.props.category as DiscussionCategory | undefined,
                title: h.props.title,
              },
            })
          : AppRoute.DiscussionEdit.href({
              params: { ...params, number: editing },
              search: {},
            });
      const session = sessionOf(h.queries.session);
      const writer = isWriter(session, h.queries.repo);
      const restore = h.props.error !== undefined;
      const form = (discussion: Discussion | null) => {
        if (session === null) return null;
        const key = draftKey(params, discussion?.number ?? null);
        const title = discussion?.title ?? h.props.title ?? "";
        const saved = discussion?.body ?? "";
        const text = draft ?? saved;
        const chosen = categoryOf(
          discussion?.category ?? h.props.category ?? "general",
        );
        return writeForm(
          h,
          discussion === null
            ? base(params)
            : `${base(params)}/${discussion.number}/edit`,
          session.csrf,
          // An announcement's author who no longer has write access can
          // still edit it, but cannot move it out of or into Announcements.
          ...(discussion !== null && chosen === "announcements" && !writer
            ? [
                h.input.attrs({
                  type: "hidden",
                  name: "category",
                  value: "announcements",
                }),
                h.p
                  .class("muted")
                  .children(
                    "Category: Announcements. Only people with write access can change it.",
                  ),
              ]
            : [
                categoryPicker(
                  h,
                  chosen === "announcements" && !writer ? "general" : chosen,
                  writer,
                ),
              ]),
          h.label.attr("for", "discussion-title").children("Title"),
          h.input
            .attrs({
              id: "discussion-title",
              name: "title",
              required: "",
              maxlength: String(MAX_DISCUSSION_TITLE),
              value: title,
              autofocus: discussion === null ? "" : undefined,
            })
            .onMount(kept(`${key}:title`, title, restore)),
          h.label.attr("for", "discussion-body").children("Text (Markdown)"),
          h.textarea
            .attrs({ id: "discussion-body", name: "body", rows: "12" })
            .value(text)
            .onMount(kept(`${key}:body`, text, restore))
            .on("input", ({ value }) =>
              DiscussionFormMessage.Edited({ value }),
            ),
          h.div.class("form-actions").children(
            h.button
              .class("primary")
              .attr("type", "submit")
              .children(
                discussion === null ? "Start discussion" : "Save changes",
              ),
            h.a
              .class("button")
              .attr(
                "href",
                discussion === null
                  ? AppRoute.Discussions.href({ params, search: {} })
                  : discussionHref(params, discussion.number),
              )
              .children("Cancel"),
          ),
        );
      };
      const gate = (body: () => ReturnType<typeof form>) =>
        AsyncResult.isInitial(h.queries.session) ||
        AsyncResult.isInitial(h.queries.repo)
          ? loading(h, "form")
          : session === null
            ? h.p(
                h.a
                  .attr("href", AppRoute.Login.href({ search: { next: here } }))
                  .children("Sign in"),
                " to take part in discussions.",
              )
            : !participates(session, h.queries.repo)
              ? h.p
                  .class("muted")
                  .children(
                    "Discussions take part with a token that writes, in a repository that is not archived.",
                  )
              : body();
      return h.section(
        repoHeader(h, params.owner, params.name, "discussions", h.queries.repo),
        h.h2(editing === undefined ? "Start a discussion" : "Edit discussion"),
        formError(h, h.props.error),
        AsyncResult.isFailure(h.queries.repo)
          ? failed(h, h.queries.repo, "repository", here)
          : editing === undefined
            ? gate(() => form(null))
            : AsyncResult.match(h.queries.discussion, {
                onInitial: () => loading(h, "discussion"),
                onFailure: (result) => failed(h, result, "discussion", here),
                onSuccess: ({ value }) =>
                  gate(() =>
                    value.author === session?.login || writer
                      ? form(value)
                      : h.p
                          .class("muted")
                          .children(
                            "Only its author or a writer can edit this discussion.",
                          ),
                  ),
              }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      GetDiscussion.layer,
    ]),
  );

// ---- one discussion ----------------------------------------------------------

export const DiscussionPage = Html.component({
  name: "DiscussionPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Number,
    after: Schema.optional(Schema.String),
    thread: Schema.optional(Schema.String),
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
    discussion: {
      query: GetDiscussion,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
    comments: {
      query: GetDiscussionComments,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
        after: props.after,
        thread: props.thread,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props, queries }) => [
      Head.title(
        `${AsyncResult.isSuccess(queries.discussion) ? queries.discussion.value.title : `Discussion #${props.number}`} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h) => {
      const params = { owner: h.props.owner, name: h.props.name };
      const number = h.props.number;
      const here = discussionHref(
        params,
        number,
        h.props.after,
        h.props.thread,
      );
      // Where this page is in the comments, carried by every comment-level
      // form so the redirect lands back on the same page.
      const place: Record<string, string> = {};
      if (h.props.after !== undefined) place.after = h.props.after;
      if (h.props.thread !== undefined) place.thread = h.props.thread;
      const placeInputs = () =>
        Object.entries(place).map(([name, value]) =>
          h.input.key(`place-${name}`).attrs({ type: "hidden", name, value }),
        );
      const action = `${base(params)}/${number}`;
      const session = sessionOf(h.queries.session);
      const writer = isWriter(session, h.queries.repo);
      const joins = participates(session, h.queries.repo);
      const discussion = AsyncResult.isSuccess(h.queries.discussion)
        ? h.queries.discussion.value
        : null;
      const lockedOut = discussion?.locked !== undefined && !writer;
      const canTalk = joins && session !== null && !lockedOut;
      const mine = (author: string) => session?.login === author;
      const isQa = discussion?.category === "q-a";
      const canAnswer =
        canTalk &&
        isQa &&
        discussion !== null &&
        (writer || mine(discussion.author));

      const tool = (
        target: string,
        label: string,
        fields: Record<string, string>,
        className?: string,
      ) =>
        session === null
          ? null
          : writeForm(
              h,
              target,
              session.csrf,
              ...Object.entries({ ...place, ...fields }).map(([name, value]) =>
                h.input.key(name).attrs({ type: "hidden", name, value }),
              ),
              h.button
                .class("link-button", className)
                .attr("type", "submit")
                .children(label),
            );

      // A comment's own tools: edit and delete (its author or a writer),
      // and, on a top-level comment, choosing the answer.
      const commentTools = (
        comment: DiscussionReply,
        topLevel: boolean,
      ): View.Content<never>[] => {
        if (!canTalk || comment.deleted !== undefined) return [];
        const tools: (View.Content<never> | null)[] = [];
        if (topLevel && canAnswer)
          tools.push(
            discussion?.answer?.id === comment.id
              ? tool(`${action}/answer`, "Unmark as answer", {
                  comment: "",
                  was: comment.id,
                })
              : tool(`${action}/answer`, "Mark as answer", {
                  comment: comment.id,
                }),
          );
        if (mine(comment.author) || writer)
          tools.push(
            discussion?.answer?.id === comment.id
              ? null
              : tool(
                  `${action}/comments/${comment.id}/delete`,
                  "Delete",
                  {},
                  "danger-link",
                ),
          );
        return tools.filter((t): t is View.Content<never> => t !== null);
      };

      const editBox = (comment: DiscussionReply) =>
        !canTalk ||
        comment.deleted !== undefined ||
        !(mine(comment.author) || writer) ||
        session === null
          ? null
          : h.details.class("edit-comment").children(
              h.summary("Edit"),
              writeForm(
                h,
                `${action}/comments/${comment.id}`,
                session.csrf,
                ...placeInputs(),
                h.label
                  .attr("for", `edit-${comment.id}`)
                  .class("visually-hidden")
                  .children("Comment"),
                h.textarea
                  .attrs({
                    id: `edit-${comment.id}`,
                    name: "body",
                    rows: "4",
                    required: "",
                  })
                  .value(comment.body),
                h.div
                  .class("form-actions")
                  .children(
                    h.button
                      .class("primary")
                      .attr("type", "submit")
                      .children("Save"),
                  ),
              ),
            );

      const commentBody = (comment: DiscussionReply) =>
        comment.deleted !== undefined
          ? h.p
              .class("muted")
              .children(`This comment was deleted by ${comment.deleted.by}.`)
          : markdown(h, comment.body, params);

      const reply = (comment: DiscussionReply) =>
        h.div
          .key(comment.id)
          .attr("id", `comment-${comment.id}`)
          .class("discussion-reply")
          .children(
            commentCard(
              h,
              {
                author: comment.author,
                at: comment.createdAt,
                verb: "replied",
                badge:
                  discussion !== null && comment.author === discussion.author
                    ? h.span.class("role-badge").children("Author")
                    : null,
                tools: commentTools(comment, false) as never,
              },
              commentBody(comment),
              editBox(comment),
            ),
          );

      const thread = (comment: DiscussionThread) => {
        const answer = discussion?.answer?.id === comment.id;
        return h.div
          .key(comment.id)
          .attr("id", `comment-${comment.id}`)
          .class("discussion-thread", answer && "is-answer")
          .children(
            commentCard(
              h,
              {
                author: comment.author,
                at: comment.createdAt,
                badge: answer
                  ? h.span.class("badge", "state-answered").children("Answer")
                  : discussion !== null && comment.author === discussion.author
                    ? h.span.class("role-badge").children("Author")
                    : null,
                tools: commentTools(comment, true) as never,
              },
              commentBody(comment),
              editBox(comment),
            ),
            comment.replies.length === 0 && !canTalk
              ? null
              : h.div.class("discussion-replies").children(
                  comment.replies.map(reply),
                  comment.replyCount > comment.replies.length
                    ? h.p
                        .class("more-replies")
                        .children(
                          h.a
                            .attr(
                              "href",
                              `${discussionHref(params, number, undefined, comment.id)}#comment-${comment.id}`,
                            )
                            .children(
                              `Show all ${plural(comment.replyCount, "reply", "replies")}`,
                            ),
                        )
                    : null,
                  canTalk && comment.deleted === undefined && session !== null
                    ? h.details.class("reply-box").children(
                        h.summary(
                          comment.replies.length === 0
                            ? "Reply"
                            : "Write a reply",
                        ),
                        writeForm(
                          h,
                          `${action}/comments`,
                          session.csrf,
                          ...placeInputs(),
                          h.input.attrs({
                            type: "hidden",
                            name: "replyTo",
                            value: comment.id,
                          }),
                          h.label
                            .attr("for", `reply-${comment.id}`)
                            .class("visually-hidden")
                            .children("Reply"),
                          h.textarea.attrs({
                            id: `reply-${comment.id}`,
                            name: "body",
                            rows: "3",
                            required: "",
                            placeholder: `Reply to ${comment.author}`,
                          }),
                          h.div
                            .class("form-actions")
                            .children(
                              h.button
                                .class("primary")
                                .attr("type", "submit")
                                .children("Reply"),
                            ),
                        ),
                      )
                    : null,
                ),
          );
      };

      const upvote = (value: Discussion) =>
        joins && session !== null && (!lockedOut || value.upvoted)
          ? writeForm(
              h,
              `${action}/upvote`,
              session.csrf,
              h.input.attrs({
                type: "hidden",
                name: "on",
                value: value.upvoted ? "0" : "1",
              }),
              h.button
                .class("upvote", value.upvoted && "active")
                .attr("type", "submit")
                .attr("aria-pressed", value.upvoted ? "true" : "false")
                .attr(
                  "aria-label",
                  // The count it shows comes first (WCAG 2.5.3).
                  value.upvoted
                    ? `${plural(value.upvotes, "upvote")}: take back yours`
                    : `${plural(value.upvotes, "upvote")}: upvote`,
                )
                .children(
                  h.span
                    .class("upvote-arrow")
                    .attr("aria-hidden", "true")
                    .children("▲"),
                  String(value.upvotes),
                ),
            )
          : h.span
              .class("upvote", "static")
              .attr("title", plural(value.upvotes, "upvote"))
              .children(
                h.span
                  .class("upvote-arrow")
                  .attr("aria-hidden", "true")
                  .children("▲"),
                String(value.upvotes),
              );

      const threads = AsyncResult.match(h.queries.comments, {
        onInitial: () => loading(h, "comments"),
        onFailure: (result) => failed(h, result, "comments", here),
        onSuccess: ({ value }) =>
          h.div(
            h.props.thread !== undefined
              ? h.p
                  .class("thread-banner")
                  .attr("role", "note")
                  .children(
                    "Showing one thread with all its replies. ",
                    h.a
                      .attr("href", discussionHref(params, number))
                      .children("Back to the discussion"),
                  )
              : h.props.after === undefined
                ? null
                : h.p(
                    h.a
                      .attr("href", discussionHref(params, number))
                      .children("Back to the first comments"),
                  ),
            value.comments.length === 0 && h.props.after !== undefined
              ? h.p.class("muted").children("No more comments on this page.")
              : null,
            value.comments.map(thread),
            value.next === null
              ? null
              : h.p.class("load-more").children(
                  h.a
                    .class("button")
                    .attr("href", discussionHref(params, number, value.next))
                    .children("More comments"),
                ),
          ),
      });

      const commentBox =
        session === null || !joins || discussion === null
          ? null
          : h.div.class("comment-box").children(
              avatar(h, session.login),
              h.div.class("comment-box-body").children(
                lockedOut
                  ? h.p
                      .class("muted")
                      .children(
                        "This discussion is locked: only collaborators with write access can comment.",
                      )
                  : h.form
                      .attrs({
                        id: "new-comment",
                        method: "post",
                        action: `${action}/comments`,
                        class: "write",
                      })
                      .children(
                        h.input.attrs({
                          type: "hidden",
                          name: "csrf",
                          value: session.csrf,
                        }),
                        h.label
                          .attr("for", "comment")
                          .children(isQa ? "Write an answer" : "Add a comment"),
                        h.textarea.attrs({
                          id: "comment",
                          name: "body",
                          rows: "6",
                          required: "",
                        }),
                      ),
                lockedOut
                  ? null
                  : h.div.class("comment-box-footer").children(
                      h.div.class("comment-box-tools").children(
                        SavedRepliesMenu(h, {
                          key: "saved-replies-comment",
                          props: { target: "comment" },
                        }),
                        h.p
                          .class("form-hint")
                          .children("Markdown is supported."),
                      ),
                      h.div.class("comment-box-actions").children(
                        h.button
                          .class("primary")
                          .attrs({ type: "submit", form: "new-comment" })
                          .children(isQa ? "Answer" : "Comment"),
                      ),
                    ),
              ),
            );

      const sidebar = (value: Discussion) => [
        sidebarSection(
          h,
          "Category",
          h.p(
            h.a
              .attr(
                "href",
                AppRoute.Discussions.href({
                  params,
                  search: { category: categoryOf(value.category) },
                }),
              )
              .children(categoryBadge(h, value.category)),
          ),
        ),
        sidebarSection(
          h,
          "Upvotes",
          h.div.class("sidebar-upvote").children(upvote(value)),
        ),
        session === null || !joins || !(writer || mine(value.author))
          ? null
          : sidebarSection(
              h,
              "Actions",
              h.div.class("sidebar-actions").children(
                lockedOut
                  ? null
                  : writeForm(
                      h,
                      `${action}/state`,
                      session.csrf,
                      h.input.attrs({
                        type: "hidden",
                        name: "state",
                        value: value.closed === undefined ? "closed" : "open",
                      }),
                      h.button
                        .attr("type", "submit")
                        .children(
                          value.closed === undefined
                            ? "Close discussion"
                            : "Reopen discussion",
                        ),
                    ),
                lockForm(h, `${action}/lock`, session.csrf, writer, value),
              ),
            ),
      ];

      return h.section
        .onMount(
          ClearDiscussionDrafts({
            keys:
              h.props.error === undefined
                ? [draftKey(params, null), draftKey(params, number)]
                : [],
          }).pipe(Mount.map(() => Component.noop)),
        )
        .children(
          repoHeader(
            h,
            params.owner,
            params.name,
            "discussions",
            h.queries.repo,
          ),
          formError(h, h.props.error),
          AsyncResult.match(h.queries.discussion, {
            onInitial: () => loading(h, "discussion"),
            onFailure: (result) => failed(h, result, "discussion", here),
            onSuccess: ({ value }) =>
              h.header
                .class("item-header")
                .children(
                  h.h2(
                    value.title,
                    " ",
                    h.span.class("item-number").children(`#${value.number}`),
                  ),
                  h.p
                    .class("item-meta")
                    .children(
                      categoryBadge(h, value.category),
                      value.answer === undefined
                        ? null
                        : h.span
                            .class("badge", "state-answered")
                            .children("Answered"),
                      value.closed === undefined
                        ? null
                        : h.span
                            .class("badge", "state-closed")
                            .children("closed"),
                      " ",
                      h.strong(value.author),
                      " started this discussion ",
                      when(h, value.createdAt),
                      ` · ${plural(value.comments, "comment")}`,
                    ),
                ),
          }),
          discussion === null
            ? null
            : h.div.class("conversation").children(
                h.div.class("conversation-main").children(
                  lockBanner(h, discussion),
                  discussion.answer === undefined
                    ? null
                    : h.p
                        .class("answer-callout")
                        .attr("role", "note")
                        .children(
                          "Answered: ",
                          h.a
                            .attr(
                              "href",
                              discussion.answerAt === undefined
                                ? `#comment-${discussion.answer.id}`
                                : `${discussionHref(params, number, discussion.answerAt.after, discussion.answerAt.thread)}#comment-${discussion.answer.id}`,
                            )
                            .children("see the marked answer"),
                          ` (chosen by ${discussion.answer.by}).`,
                        ),
                  commentCard(
                    h,
                    {
                      author: discussion.author,
                      at: discussion.createdAt,
                      verb: "started",
                      badge: h.span.class("role-badge").children("Author"),
                      tools:
                        canTalk && (mine(discussion.author) || writer)
                          ? [
                              h.a
                                .attr(
                                  "href",
                                  AppRoute.DiscussionEdit.href({
                                    params: { ...params, number },
                                    search: {},
                                  }),
                                )
                                .children("Edit"),
                            ]
                          : [],
                    },
                    discussion.body.trim() === ""
                      ? h.p.class("muted").children("No description.")
                      : markdown(h, discussion.body, params),
                    discussion.editedAt === undefined
                      ? null
                      : h.p
                          .class("muted", "edited-note")
                          .children("Edited ", when(h, discussion.editedAt)),
                  ),
                  h.div.class("discussion-threads").children(threads),
                  commentBox,
                ),
                h.aside
                  .class("sidebar")
                  .attr("aria-label", "About this discussion")
                  .children(...sidebar(discussion)),
              ),
        );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      GetDiscussion.layer,
      GetDiscussionComments.layer,
    ]),
  );
