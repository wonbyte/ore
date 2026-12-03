// The web UI's browser entry: hydrate the server-rendered page, then
// handle navigation in the page. Built by `npm run build:ui` into
// public/ui/client.js, which Workers static assets serve.

import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserRouter, HtmlHydrate } from "effect/ui/html";
import { ApiFetch } from "../src/ui/api";
import { App } from "../src/ui/App";
import { AppRoute } from "../src/ui/routes";

const root = document.getElementById("app");
const stateNode = document.getElementById("state");

if (root !== null && stateNode?.textContent) {
  const state: unknown = JSON.parse(stateNode.textContent);
  const Main = HtmlHydrate.hydrate(
    App,
    Router.props(AppRoute),
    root,
    state as never,
  ).pipe(
    Layer.provide([
      BrowserRouter.layer({ routes: AppRoute }),
      ApiFetch.browser,
    ]),
  );
  Layer.launch(Main).pipe(Effect.runFork);
}
