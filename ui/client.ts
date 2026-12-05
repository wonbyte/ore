// The web UI's browser entry: hydrate the server-rendered page, then
// handle navigation in the page. Built by `npm run build:ui` into
// public/ui/client.js, which Workers static assets serve.

import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserRouter, HtmlHydrate } from "effect/ui/html";
import { ApiFetch } from "../src/ui/api";
import { App } from "../src/ui/App";
import { AppRoute } from "../src/ui/routes";
import { installPalette } from "./palette";
import { installPasskeys } from "./passkeys";
import { installSavedReplies } from "./replies";
import { installShortcuts } from "./shortcuts";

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
  markSelectedLine(root);
  installShortcuts();
  installSavedReplies();
  installPalette();
  installPasskeys();
}

// The router moves between pages with history.pushState, which leaves
// CSS :target where it was, so the line a #L<n> link names is marked with
// a class instead: on load, on back and forward, and whenever the page
// re-renders (a navigation that lands on it).
function markSelectedLine(root: HTMLElement): void {
  let queued = false;
  const mark = () => {
    queued = false;
    const id = location.hash.slice(1);
    const wanted = /^L[0-9]+$/.test(id) ? document.getElementById(id) : null;
    for (const line of document.querySelectorAll(".line.selected"))
      if (line !== wanted) line.classList.remove("selected");
    if (wanted !== null && !wanted.classList.contains("selected"))
      wanted.classList.add("selected");
  };
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(mark);
  };
  new MutationObserver(queue).observe(root, { childList: true, subtree: true });
  addEventListener("popstate", queue);
  addEventListener("hashchange", queue);
  // A click on a link to another line of the same page changes only the
  // hash, which pushState does not announce.
  addEventListener("click", () => setTimeout(queue, 0));
  queue();
}
