// Search across ore (src/api/sitesearch.ts): repositories, issues and
// pull requests, or code, from the header's search box. The page says
// what the search covered.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { SearchSite } from "../api";
import { AppRoute } from "../routes";
import { fileResult } from "./Search";
import {
  date,
  draftBadge,
  failed,
  loading,
  stateBadge,
  topicChips,
  when,
} from "../views";

type SearchType = "repositories" | "issues" | "code";

const TABS: readonly { readonly type: SearchType; readonly text: string }[] = [
  { type: "repositories", text: "Repositories" },
  { type: "issues", text: "Issues and pull requests" },
  { type: "code", text: "Code" },
];

// What a search covered, in words.
function coverage(type: SearchType, scope: string): string {
  if (type === "code")
    return scope === "none"
      ? "Code search is not set up here."
      : scope === "repository-index"
        ? "Every file of this repository's default branch, as indexed."
        : "Every file of the default branches across ore, as indexed, best match first. repo:owner/name or owner:name narrows it.";
  if (type === "repositories")
    return scope === "owner"
      ? "All of this owner's repositories you can see."
      : scope === "yours"
        ? "Your repositories, your stars, the repositories of your issues and pull requests, and recently active public ones."
        : "Recently active public repositories. Sign in to search your own too.";
  return scope === "index"
    ? "Titles, text and issue comments across ore, best match first."
    : scope === "repository-index"
      ? "Titles, text and issue comments in this repository, best match first."
      : scope === "repository"
        ? "Titles and text in this repository, newest first."
        : scope === "yours"
          ? "Titles of the issues and pull requests you opened, are assigned to or are asked to review. Add repo:owner/name to search one repository's."
          : "Add repo:owner/name to search a repository's issues and pull requests, or sign in to search your own.";
}

// A hit's matched passage, its matches marked.
function snippet<Msg>(h: Html.H<Msg>, parts: readonly string[] | undefined) {
  if (parts === undefined || parts.every((part) => part.trim() === ""))
    return null;
  return h.p
    .class("search-snippet")
    .children(
      parts.map((part, i) =>
        i % 2 === 1 ? h.mark.key(String(i)).children(part) : part,
      ),
    );
}

export const SiteSearchPage = Html.component({
  name: "SiteSearchPage",
  props: Schema.Struct({
    q: Schema.optional(Schema.String),
    type: Schema.Literals(["repositories", "issues", "code"]),
    before: Schema.optional(Schema.Number),
    offset: Schema.optional(Schema.Number),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    results: {
      query: SearchSite,
      // Nothing is asked until there is something to look for.
      args: ({ props }) =>
        props.q === undefined
          ? undefined
          : {
              q: props.q,
              type: props.type,
              before: props.before,
              offset: props.offset,
            },
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(props.q === undefined ? "Search" : `${props.q} · Search`),
    ],
    view: (h) => {
      const { q, type, before, offset } = h.props;
      const href = (change: {
        type?: SearchType;
        before?: number;
        offset?: number;
      }) =>
        AppRoute.SiteSearch.href({
          search: {
            q,
            type: change.type ?? type,
            before: change.before,
            offset: change.offset,
          },
        });
      return h.section(
        h.h1("Search"),
        h.form
          .class("search-form")
          .attrs({ method: "get", action: "/search", role: "search" })
          .children(
            h.input.attrs({ type: "hidden", name: "type", value: type }),
            h.label
              .attr("for", "site-q")
              .class("visually-hidden")
              .children("Search for"),
            h.input.attrs({
              id: "site-q",
              type: "search",
              name: "q",
              value: q ?? "",
              placeholder:
                type === "issues"
                  ? "Words, is:open, is:pr, repo:owner/name"
                  : type === "code"
                    ? "Text, repo:owner/name, owner:name"
                    : "Words, owner:name",
              autocomplete: "off",
            }),
            h.button.class("primary").attr("type", "submit").children("Search"),
          ),
        h.nav
          .class("segmented")
          .attr("aria-label", "What to search")
          .children(
            TABS.map((tab) =>
              h.a
                .key(tab.type)
                .class("segment", tab.type === type && "active")
                .attr("aria-current", tab.type === type ? "page" : "false")
                .attr("href", href({ type: tab.type }))
                .children(tab.text),
            ),
          ),
        q === undefined
          ? h.p
              .class("muted")
              .children(
                type === "code"
                  ? "Search the files of every default branch you can read for a piece of text, three characters or more, punctuation and all; case is ignored. repo:owner/name searches one repository, owner:name one owner's."
                  : type === "issues"
                    ? "Search issues and pull requests by words in their titles and text. is:issue, is:pr, is:open, is:closed and is:merged narrow it; repo:owner/name searches one repository."
                    : "Search repositories by name, description or topic. owner:name searches one owner's.",
              )
          : AsyncResult.match(h.queries.results, {
              onInitial: () => loading(h, "results"),
              onFailure: (result) => failed(h, result, "search", href({})),
              onSuccess: ({ value }) => {
                const repos = value.repositories ?? [];
                const items = value.items ?? [];
                const files = value.files ?? [];
                const indexed =
                  value.scope === "index" || value.scope === "repository-index";
                const count =
                  value.type === "repositories"
                    ? repos.length
                    : value.type === "code"
                      ? files.length
                      : items.length;
                return [
                  h.p
                    .class("muted small search-coverage")
                    .children(
                      coverage(type, value.scope),
                      value.complete === false
                        ? " Not every candidate was read: add words to narrow it."
                        : "",
                    ),
                  count === 0
                    ? h.div
                        .class("blankslate")
                        .children(
                          h.p(h.strong("Nothing matched.")),
                          h.p
                            .class("muted")
                            .children(
                              value.next !== null && value.next !== undefined
                                ? indexed
                                  ? "Others may, among repositories this page did not check: see More results below."
                                  : "Older ones may: see Older below."
                                : "Try other words, or fewer of them.",
                            ),
                        )
                    : value.type === "code"
                      ? h.ol.class("search-results").children(
                          files.map((file) =>
                            fileResult(
                              h,
                              { owner: file.owner, name: file.name },
                              undefined,
                              file,
                              true,
                              {
                                // The words searched for, as one text.
                                query: (q ?? "")
                                  .split(/\s+/)
                                  .filter(
                                    (word) =>
                                      !/^(repo|owner|user|org|is):/i.test(
                                        word,
                                      ) && word !== "",
                                  )
                                  .join(" "),
                                caseSensitive: false,
                              },
                            ),
                          ),
                        )
                      : value.type === "repositories"
                        ? h.ul.class("list explore").children(
                            repos.map((repo) =>
                              h.li.key(`${repo.owner}/${repo.name}`).children(
                                h.a
                                  .class("repo-name")
                                  .attr(
                                    "href",
                                    AppRoute.Repo.href({
                                      params: {
                                        owner: repo.owner,
                                        name: repo.name,
                                      },
                                    }),
                                  )
                                  .children(`${repo.owner}/${repo.name}`),
                                repo.visibility === "private"
                                  ? h.span.class("label").children("private")
                                  : null,
                                repo.fork
                                  ? h.span.class("label").children("fork")
                                  : null,
                                repo.archived
                                  ? h.span.class("label").children("archived")
                                  : null,
                                repo.description === ""
                                  ? null
                                  : h.p
                                      .class("muted")
                                      .children(repo.description),
                                topicChips(h, repo.topics),
                                repo.lastPushAt === null
                                  ? null
                                  : h.p
                                      .class("muted small")
                                      .children(
                                        `Pushed ${date(repo.lastPushAt)}`,
                                      ),
                              ),
                            ),
                          )
                        : h.ul.class("list work-list").children(
                            items.map((item) => {
                              const params = {
                                owner: item.owner,
                                name: item.name,
                                number: item.number,
                              };
                              return h.li
                                .key(
                                  `${item.owner}/${item.name}/${item.kind}/${item.number}`,
                                )
                                .children(
                                  h.div.class("work-row").children(
                                    stateBadge(h, item.state),
                                    draftBadge(h, item),
                                    h.a
                                      .class("work-title")
                                      .attr(
                                        "href",
                                        item.kind === "pull"
                                          ? AppRoute.Pull.href({ params })
                                          : AppRoute.Issue.href({ params }),
                                      )
                                      .children(item.title),
                                  ),
                                  h.p.class("muted small").children(
                                    h.a
                                      .attr(
                                        "href",
                                        AppRoute.Repo.href({
                                          params: {
                                            owner: item.owner,
                                            name: item.name,
                                          },
                                        }),
                                      )
                                      .children(`${item.owner}/${item.name}`),
                                    ` ${item.kind === "pull" ? "pull request" : "issue"} #${item.number}`,
                                    item.author === null
                                      ? ""
                                      : ` by ${item.author}`,
                                    " · updated ",
                                    when(h, item.at),
                                  ),
                                  snippet(h, item.snippet),
                                );
                            }),
                          ),
                  indexed
                    ? h.p
                        .class("pager")
                        .children(
                          offset !== undefined
                            ? h.a
                                .attr("href", href({}))
                                .children("Best matches")
                            : null,
                          value.next === null || value.next === undefined
                            ? null
                            : h.a
                                .attr("href", href({ offset: value.next }))
                                .children("More results"),
                        )
                    : h.p
                        .class("pager")
                        .children(
                          before !== undefined
                            ? h.a.attr("href", href({})).children("Newest")
                            : null,
                          value.next === null || value.next === undefined
                            ? null
                            : h.a
                                .attr("href", href({ before: value.next }))
                                .children("Older"),
                        ),
                ];
              },
            }),
      );
    },
  })
  .pipe(Component.provide([SearchSite.layer]));
