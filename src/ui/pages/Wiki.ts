// A repository's wiki (src/api/wiki.ts): its home page, each page with
// the list of pages beside it, an editor for writers, and each page's
// history. Saves are form posts (src/api/forms.ts) that name the version
// they were made from; a refused one comes back to the editor with the
// text that was typed (kept in the tab's session storage, as the file
// editor keeps it).

import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetRepo,
  GetWikiHistory,
  GetWikiPage,
  ListWikiPages,
} from "../api";
import type { WikiPage, WikiPages } from "../domain";
import { AppRoute } from "../routes";
import {
  date,
  failed,
  formError,
  loading,
  markdown,
  plural,
  repoHeader,
  when,
  writeForm,
  writes,
} from "../views";
import { EditorText } from "./FileEdit";

// The page a wiki opens on, when it has one.
export const WIKI_HOME = "home";

const DONE: Record<string, string> = { deleted: "The page was deleted." };

type Params = { readonly owner: string; readonly name: string };

function pageHref(params: Params, page: string, version?: number) {
  return AppRoute.WikiPage.href({
    params: { ...params, page },
    search: { version },
  });
}

function notFound(result: AsyncResult.AsyncResult<unknown, unknown>): boolean {
  if (!AsyncResult.isFailure(result)) return false;
  const error = Option.getOrUndefined(AsyncResult.error(result)) as
    { readonly status?: number } | undefined;
  return error?.status === 404;
}

// The pages beside the one shown, by title, with Home first.
function sidebar<Msg>(
  h: Html.H<Msg>,
  params: Params,
  pages: WikiPages["pages"],
  active: string | undefined,
): View.Content<Msg> {
  const sorted = [
    ...pages.filter((page) => page.slug === WIKI_HOME),
    ...pages.filter((page) => page.slug !== WIKI_HOME),
  ];
  return h.nav
    .class("wiki-sidebar")
    .attr("aria-label", "Wiki pages")
    .children(
      h.h3(plural(pages.length, "page")),
      h.ul.children(
        sorted.map((page) =>
          h.li.key(page.slug).children(
            h.a
              .attr("href", pageHref(params, page.slug))
              .class(page.slug === active && "active")
              .attr("aria-current", page.slug === active ? "page" : "false")
              .children(page.title),
          ),
        ),
      ),
    );
}

function layout<Msg>(
  h: Html.H<Msg>,
  main: View.Content<Msg>,
  side: View.Content<Msg> | null,
): View.Content<Msg> {
  return h.div
    .class("wiki-layout")
    .children(h.div.class("wiki-main").children(main), side);
}

function newPageLink<Msg>(h: Html.H<Msg>, params: Params, title?: string) {
  return h.a
    .class("button", "primary")
    .attr("href", AppRoute.WikiNew.href({ params, search: { title } }))
    .children(title === undefined ? "New page" : `Create ${title}`);
}

// A page as it reads: its title, who changed it last, and its text.
function article<Msg>(
  h: Html.H<Msg>,
  params: Params,
  page: WikiPage,
  canWrite: boolean,
): View.Content<Msg> {
  const old = page.current === false;
  return h.article.class("wiki-page").children(
    h.div.class("wiki-page-head").children(
      h.h2(page.title),
      h.div.class("wiki-actions").children(
        h.a
          .class("button")
          .attr(
            "href",
            AppRoute.WikiHistory.href({
              params: { ...params, page: page.slug },
            }),
          )
          .children("History"),
        canWrite && !old
          ? h.a
              .class("button")
              .attr(
                "href",
                AppRoute.WikiEdit.href({
                  params: { ...params, page: page.slug },
                  search: {},
                }),
              )
              .children("Edit")
          : null,
        canWrite && !old ? newPageLink(h, params) : null,
      ),
    ),
    old
      ? h.p
          .class("wiki-old")
          .attr("role", "note")
          .children(
            `This is version ${page.version} of the page. `,
            h.a
              .attr("href", pageHref(params, page.slug))
              .children("See it as it is now"),
            ".",
          )
      : null,
    page.updatedBy === undefined || page.updatedAt === undefined
      ? null
      : h.p
          .class("muted", "wiki-meta")
          .children(
            h.strong(page.updatedBy),
            old ? " saved this version " : " edited this page ",
            when(h, page.updatedAt),
            ` · ${plural(page.version, "version")}`,
          ),
    page.body.trim() === ""
      ? h.p.class("muted").children("This page has no text yet.")
      : markdown(h, page.body, params),
  );
}

function sessionOf(
  session: AsyncResult.AsyncResult<
    { csrf: string; scope: string } | null,
    unknown
  >,
) {
  return AsyncResult.isSuccess(session) ? session.value : null;
}

// ---- the home page ----------------------------------------------------------

export const WikiHomePage = Html.component({
  name: "WikiHomePage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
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
    pages: {
      query: ListWikiPages,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    home: {
      query: GetWikiPage,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        page: WIKI_HOME,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Wiki · ${props.owner}/${props.name}`)],
    view: (h) => {
      const params = { owner: h.props.owner, name: h.props.name };
      const here = AppRoute.Wiki.href({ params, search: {} });
      const session = sessionOf(h.queries.session);
      const canWrite =
        AsyncResult.isSuccess(h.queries.repo) &&
        h.queries.repo.value.archived === undefined &&
        writes(session, h.queries.repo.value.yourRole);
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      return h.section(
        repoHeader(h, params.owner, params.name, "wiki", h.queries.repo),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        AsyncResult.match(h.queries.pages, {
          onInitial: () => loading(h, "wiki"),
          onFailure: (result) => failed(h, result, "repository", here),
          onSuccess: ({ value: { pages } }) => {
            const side =
              pages.length === 0 ? null : sidebar(h, params, pages, WIKI_HOME);
            if (AsyncResult.isSuccess(h.queries.home))
              return layout(
                h,
                article(h, params, h.queries.home.value, canWrite),
                side,
              );
            if (AsyncResult.isInitial(h.queries.home))
              return loading(h, "wiki");
            if (!notFound(h.queries.home))
              return failed(h, h.queries.home, "page", here);
            // No home page: the list of pages, or how to begin.
            if (pages.length === 0)
              return h.div
                .class("blank-slate")
                .children(
                  h.h2("Welcome to the wiki"),
                  h.p
                    .class("muted")
                    .children(
                      "Wikis hold a project's long-form documentation: guides, decisions, how-tos.",
                    ),
                  canWrite
                    ? newPageLink(h, params, "Home")
                    : h.p
                        .class("muted")
                        .children("This wiki has no pages yet."),
                );
            return layout(
              h,
              h.div(
                h.div.class("wiki-page-head").children(
                  h.h2("Pages"),
                  canWrite
                    ? h.div.class("wiki-actions").children(
                        h.a
                          .class("button")
                          .attr(
                            "href",
                            AppRoute.WikiNew.href({
                              params,
                              search: { title: "Home" },
                            }),
                          )
                          .children("Add a home page"),
                        newPageLink(h, params),
                      )
                    : null,
                ),
                h.ul
                  .class("list")
                  .children(
                    pages.map((page) =>
                      h.li
                        .key(page.slug)
                        .children(
                          h.a
                            .attr("href", pageHref(params, page.slug))
                            .children(h.strong(page.title)),
                          h.span
                            .class("muted")
                            .children(
                              ` · ${page.updatedBy}, `,
                              when(h, page.updatedAt),
                            ),
                        ),
                    ),
                  ),
              ),
              null,
            );
          },
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      ListWikiPages.layer,
      GetWikiPage.layer,
    ]),
  );

// ---- one page ---------------------------------------------------------------

export const WikiPageView = Html.component({
  name: "WikiPageView",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    page: Schema.String,
    version: Schema.optional(Schema.Number),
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
    pages: {
      query: ListWikiPages,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    page: {
      query: GetWikiPage,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        page: props.page,
        version: props.version,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`${props.page} · Wiki · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const params = { owner: h.props.owner, name: h.props.name };
      const here = pageHref(params, h.props.page, h.props.version);
      const session = sessionOf(h.queries.session);
      const canWrite =
        AsyncResult.isSuccess(h.queries.repo) &&
        h.queries.repo.value.archived === undefined &&
        writes(session, h.queries.repo.value.yourRole);
      const side = AsyncResult.isSuccess(h.queries.pages)
        ? sidebar(h, params, h.queries.pages.value.pages, h.props.page)
        : null;
      return h.section(
        repoHeader(h, params.owner, params.name, "wiki", h.queries.repo),
        formError(h, h.props.error),
        AsyncResult.match(h.queries.page, {
          onInitial: () => loading(h, "page"),
          onFailure: (result) =>
            notFound(result) && h.props.version === undefined
              ? layout(
                  h,
                  h.div.class("blank-slate").children(
                    h.h2("No such page"),
                    h.p
                      .class("muted")
                      .children(
                        "This wiki has no page here: it was deleted, or never made.",
                      ),
                    h.p(
                      h.a
                        .attr(
                          "href",
                          AppRoute.WikiHistory.href({
                            params: { ...params, page: h.props.page },
                          }),
                        )
                        .children("See its history"),
                      " · ",
                      h.a
                        .attr(
                          "href",
                          AppRoute.Wiki.href({ params, search: {} }),
                        )
                        .children("Back to the wiki"),
                    ),
                  ),
                  side,
                )
              : failed(h, result, "page", here),
          onSuccess: ({ value }) =>
            layout(h, article(h, params, value, canWrite), side),
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      ListWikiPages.layer,
      GetWikiPage.layer,
    ]),
  );

// ---- the editor -------------------------------------------------------------

const WikiEditMessage = UiSchema.TaggedEnum({
  Edited: { value: Schema.String },
});

export const WikiEditPage = Html.component({
  name: "WikiEditPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    // The page edited; absent for a new page.
    page: Schema.optional(Schema.String),
    // A new page's title to start from.
    title: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
  }),
  // The text being written; null until typed in, when the saved text
  // shows.
  model: Schema.NullOr(Schema.String),
  message: WikiEditMessage,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    page: {
      query: GetWikiPage,
      args: ({ props }) =>
        props.page === undefined
          ? undefined
          : { owner: props.owner, name: props.name, page: props.page },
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
        `${props.page === undefined ? "New page" : `Edit ${props.page}`} · Wiki · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h, draft) => {
      const params = { owner: h.props.owner, name: h.props.name };
      const editing = h.props.page;
      const here =
        editing === undefined
          ? AppRoute.WikiNew.href({ params, search: { title: h.props.title } })
          : AppRoute.WikiEdit.href({
              params: { ...params, page: editing },
              search: {},
            });
      const session = sessionOf(h.queries.session);
      const repo = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value
        : null;
      const base = `/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.name)}/wiki`;
      const form = (page: WikiPage | null) => {
        if (session === null) return null;
        const saved = page?.body ?? "";
        const text = draft ?? saved;
        const cancel =
          page === null
            ? AppRoute.Wiki.href({ params, search: {} })
            : pageHref(params, page.slug);
        return h.div(
          writeForm(
            h,
            page === null ? base : `${base}/${page.slug}`,
            session.csrf,
            ...(page === null
              ? []
              : [
                  h.input.attrs({
                    type: "hidden",
                    name: "version",
                    value: String(page.version),
                  }),
                ]),
            h.label.attr("for", "wiki-title").children("Title"),
            h.input.attrs({
              id: "wiki-title",
              name: "title",
              required: "",
              maxlength: "100",
              value: page?.title ?? h.props.title ?? "",
              autofocus: page === null ? "" : undefined,
            }),
            ...(page === null
              ? [
                  h.p
                    .class("muted", "hint")
                    .children(
                      "The title names the page's address, which stays when the title changes later.",
                    ),
                ]
              : []),
            h.label.attr("for", "wiki-body").children("Text (Markdown)"),
            h.textarea
              .attrs({ id: "wiki-body", name: "body", rows: "22" })
              .value(text)
              .onMount(
                EditorText({
                  text,
                  key: `ore-wiki-draft:${params.owner}/${params.name}:${page?.slug ?? "new"}`,
                  restore: h.props.error !== undefined,
                }).pipe(Mount.map(() => Component.noop)),
              )
              .on("input", ({ value }) => WikiEditMessage.Edited({ value })),
            h.label
              .attr("for", "wiki-message")
              .children("Note about this change (optional)"),
            h.input.attrs({
              id: "wiki-message",
              name: "message",
              maxlength: "200",
              placeholder:
                page === null ? "Create the page" : `Update ${page.title}`,
            }),
            h.div.class("form-actions").children(
              h.button
                .class("primary")
                .attr("type", "submit")
                .children(page === null ? "Create page" : "Save page"),
              h.a.class("button").attr("href", cancel).children("Cancel"),
            ),
          ),
          page === null
            ? null
            : h.details.class("danger-zone").children(
                h.summary("Delete this page"),
                writeForm(
                  h,
                  `${base}/${page.slug}/delete`,
                  session.csrf,
                  h.input.attrs({
                    type: "hidden",
                    name: "version",
                    value: String(page.version),
                  }),
                  h.p
                    .class("muted")
                    .children(
                      "Its history stays, and a page made again with this title continues it.",
                    ),
                  h.button
                    .class("danger")
                    .attr("type", "submit")
                    .children("Delete this page"),
                ),
              ),
        );
      };
      const gate = (body: () => ReturnType<typeof form>) =>
        AsyncResult.isInitial(h.queries.session) || repo === null
          ? loading(h, "editor")
          : session === null
            ? h.p(
                h.a
                  .attr("href", AppRoute.Login.href({ search: { next: here } }))
                  .children("Sign in"),
                " to edit the wiki.",
              )
            : repo.archived !== undefined || !writes(session, repo.yourRole)
              ? h.p
                  .class("muted")
                  .children(
                    "Only writers, signed in with a token that writes, can edit the wiki.",
                  )
              : body();
      return h.section(
        repoHeader(h, params.owner, params.name, "wiki", h.queries.repo),
        h.h2(editing === undefined ? "New page" : "Edit page"),
        formError(h, h.props.error),
        AsyncResult.isFailure(h.queries.repo)
          ? failed(h, h.queries.repo, "repository", here)
          : editing === undefined
            ? gate(() => form(null))
            : AsyncResult.match(h.queries.page, {
                onInitial: () => loading(h, "page"),
                onFailure: (result) => failed(h, result, "page", here),
                onSuccess: ({ value }) => gate(() => form(value)),
              }),
      );
    },
  })
  .pipe(
    Component.provide([CurrentSession.layer, GetRepo.layer, GetWikiPage.layer]),
  );

// ---- history ----------------------------------------------------------------

export const WikiHistoryPage = Html.component({
  name: "WikiHistoryPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    page: Schema.String,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    history: {
      query: GetWikiHistory,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        page: props.page,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(
        `History of ${props.page} · Wiki · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h) => {
      const params = { owner: h.props.owner, name: h.props.name };
      const here = AppRoute.WikiHistory.href({
        params: { ...params, page: h.props.page },
      });
      return h.section(
        repoHeader(h, params.owner, params.name, "wiki", h.queries.repo),
        AsyncResult.match(h.queries.history, {
          onInitial: () => loading(h, "history"),
          onFailure: (result) => failed(h, result, "page", here),
          onSuccess: ({ value }) =>
            h.div(
              h.div
                .class("wiki-page-head")
                .children(
                  h.h2(`History of ${value.title}`),
                  value.deleted
                    ? null
                    : h.div
                        .class("wiki-actions")
                        .children(
                          h.a
                            .class("button")
                            .attr("href", pageHref(params, value.slug))
                            .children("View the page"),
                        ),
                ),
              value.deleted
                ? h.p
                    .class("muted")
                    .children("This page was deleted; its history stays.")
                : null,
              h.ol
                .class("list", "wiki-history")
                .children(
                  value.history.map((change) =>
                    h.li
                      .key(String(change.version))
                      .children(
                        h.div
                          .class("wiki-change")
                          .children(
                            change.deleted === true
                              ? h.strong("Deleted")
                              : h.a
                                  .attr(
                                    "href",
                                    pageHref(
                                      params,
                                      value.slug,
                                      change.version,
                                    ),
                                  )
                                  .children(h.strong(change.title)),
                            h.span
                              .class("muted")
                              .children(
                                ` · version ${change.version} by ${change.by} `,
                                h.time
                                  .attr("datetime", change.at)
                                  .children(date(change.at)),
                              ),
                          ),
                        change.message === ""
                          ? null
                          : h.p.class("wiki-note").children(change.message),
                      ),
                  ),
                ),
            ),
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetWikiHistory.layer]));
