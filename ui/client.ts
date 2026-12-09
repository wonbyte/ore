// The web UI's browser entry: hydrate the server-rendered page, then
// handle navigation in the page. Built by `npm run build:ui` into
// public/ui/client.js, which Workers static assets serve.

import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserRouter, HtmlHydrate } from "effect/ui/html";
import { ApiFetch } from "../src/ui/api/base";
import { App } from "../src/ui/App";
import { AppRoute } from "../src/ui/routes";
import { installBoard } from "./board";
import { installRouteFocus } from "./focus";
import { installJoin } from "./join";
import { installLines } from "./lines";
import { installPalette } from "./palette";
import { installPasskeys } from "./passkeys";
import { installSavedReplies } from "./replies";
import { installShortcuts } from "./shortcuts";
import { installUpload } from "./upload";

const root = document.getElementById("app");
const stateNode = document.getElementById("state");

if (root !== null && stateNode?.textContent) {
  keepServedText(root);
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
  installLines(root);
  revealActiveTab(root);
  installShortcuts();
  installRouteFocus();
  installSavedReplies();
  installPalette();
  installPasskeys();
  installJoin();
  installBoard();
  installUpload();
}

// A text field's text as the server rendered it is the textarea's child
// text, which hydration removes (effect/ui renders a textarea's text as its
// value, not a child), and it writes the value only where it differs from
// the field's, which right after rendering it never does: the field would
// fall back to its now-empty default, so an edit form opened empty and
// saving it would erase the text. Writing each value to itself first makes
// it the field's own, which removing the child no longer changes.
function keepServedText(root: HTMLElement): void {
  for (const field of root.querySelectorAll("textarea"))
    field.value = field.value;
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
