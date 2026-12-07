// The web UI's browser entry: hydrate the server-rendered page, then
// handle navigation in the page. Built by `npm run build:ui` into
// public/ui/client.js, which Workers static assets serve.

import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserRouter, HtmlHydrate } from "effect/ui/html";
import { ApiFetch } from "../src/ui/api";
import { App } from "../src/ui/App";
import { AppRoute } from "../src/ui/routes";
import { installBoard } from "./board";
import { installJoin } from "./join";
import { installPalette } from "./palette";
import { installPasskeys } from "./passkeys";
import { installSavedReplies } from "./replies";
import { installShortcuts } from "./shortcuts";
import { installUpload } from "./upload";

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
  revealActiveTab(root);
  installShortcuts();
  installSavedReplies();
  installPalette();
  installPasskeys();
  installJoin();
  installBoard();
  installUpload();
}

// On a narrow screen a row of tabs scrolls sideways, and the page's own
// tab (Insights, Settings) can start out of sight: it is scrolled to the
// middle of the row once each time a different tab becomes the active one.
function revealActiveTab(root: HTMLElement): void {
  let shown: Element | null = null;
  let queued = false;
  const reveal = () => {
    queued = false;
    const tab = document.querySelector("nav.tabs a.active");
    const row = tab?.parentElement;
    if (tab === null || tab === shown || row == null) return;
    // Not yet marked shown while the row fits: a narrower window later
    // (resize, rotation) still brings it into view.
    if (row.scrollWidth <= row.clientWidth) return;
    shown = tab;
    const at = tab.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    row.scrollLeft += at.left - box.left - (box.width - at.width) / 2;
  };
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(reveal);
  }).observe(root, { childList: true, subtree: true });
  addEventListener("resize", () => {
    shown = null;
    reveal();
  });
  reveal();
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
