// Explore: public repositories, recently active or under one topic
// (src/api/explore.ts). Topics link here from repository pages.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { ListExplore } from "../api";
import { AppRoute } from "../routes";
import { date, failed, loading, topicChips } from "../views";

export const ExplorePage = Html.component({
  name: "ExplorePage",
  props: Schema.Struct({
    topic: Schema.optional(Schema.String),
    page: Schema.optional(Schema.Number),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    explore: {
      query: ListExplore,
      args: ({ props }) => ({ topic: props.topic, page: props.page }),
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(
        props.topic === undefined ? "Explore" : `Topic: ${props.topic}`,
      ),
    ],
    view: (h) => {
      const { topic, page } = h.props;
      const href = (next: number | undefined) =>
        AppRoute.Explore.href({ search: { topic, page: next } });
      return h.section(
        h.h1(topic === undefined ? "Explore" : `Topic: ${topic}`),
        h.p
          .class("muted")
          .children(
            topic === undefined
              ? "Public repositories, most recently active first."
              : [
                  "Public repositories about this topic. ",
                  h.a
                    .attr("href", AppRoute.Explore.href({ search: {} }))
                    .children("All repositories"),
                ],
          ),
        AsyncResult.match(h.queries.explore, {
          onInitial: () => loading(h, "repositories"),
          onFailure: (result) => failed(h, result, "repositories", href(page)),
          onSuccess: ({ value }) => [
            value.repos.length === 0
              ? h.p
                  .class("muted")
                  .children(
                    page === undefined || page === 1
                      ? "No public repositories here yet."
                      : "No more repositories.",
                  )
              : h.ul.class("list explore").children(
                  value.repos.map((repo) =>
                    h.li.key(`${repo.owner}/${repo.name}`).children(
                      h.a
                        .class("repo-name")
                        .attr(
                          "href",
                          AppRoute.Repo.href({
                            params: { owner: repo.owner, name: repo.name },
                          }),
                        )
                        .children(`${repo.owner}/${repo.name}`),
                      repo.fork ? h.span.class("label").children("fork") : null,
                      repo.archived
                        ? h.span.class("label").children("archived")
                        : null,
                      repo.description === ""
                        ? null
                        : h.p.class("muted").children(repo.description),
                      topicChips(h, repo.topics),
                      repo.lastPushAt === null
                        ? null
                        : h.p
                            .class("muted small")
                            .children(`Pushed ${date(repo.lastPushAt)}`),
                    ),
                  ),
                ),
            h.p
              .class("pager")
              .children(
                page !== undefined && page > 1
                  ? h.a
                      .attr("href", href(page === 2 ? undefined : page - 1))
                      .children("Newer")
                  : null,
                value.next === null
                  ? null
                  : h.a.attr("href", href(value.next)).children("Older"),
              ),
          ],
        }),
      );
    },
  })
  .pipe(Component.provide([ListExplore.layer]));
