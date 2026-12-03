// The front page: the signed-in user's repositories, or a pointer to sign in.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentUser } from "../api";
import { AppRoute } from "../routes";
import { failed, loading } from "../views";
import { OwnerPage } from "./Owner";

export const HomePage = Html.component({
  name: "HomePage",
  model: Schema.Null,
  message: Schema.Never,
  queries: { me: { query: CurrentUser, args: () => ({}) } },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Home")],
    view: (h) =>
      AsyncResult.match(h.queries.me, {
        onInitial: () => loading(h, "your account"),
        onFailure: (result) =>
          failed(h, result, "account", AppRoute.Home.href()),
        onSuccess: ({ value }) =>
          value === null
            ? h.section(
                h.h1("ore"),
                h.p("A git host that runs on Cloudflare."),
                h.p(
                  h.a
                    .attr("href", AppRoute.Login.href({ search: {} }))
                    .children("Sign in"),
                  " with a personal access token to see your repositories.",
                ),
              )
            : OwnerPage(h, {
                key: value.user.login,
                props: { owner: value.user.login },
              }),
      }),
  })
  .pipe(Component.provide(CurrentUser.layer));
