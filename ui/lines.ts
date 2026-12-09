// The lines a file view's address selects (#L12, #L12-L20), marked and
// kept in view.
//
// The router moves between pages with history.pushState, which leaves
// CSS :target where it was, so the selected lines are marked with a
// class instead: on load, on back and forward, and whenever the page
// re-renders (a navigation that lands on it, or the file arriving after
// its query).
//
// A click on a line number selects that line without moving the page,
// and a shift-click selects the range up to it; the address follows, so
// it can be copied and shared. Only arriving at an address (a link, a
// reload, back or forward) scrolls, once, and puts the first selected
// line below the sticky header with a few lines of context above it.

import {
  clickLine,
  formatLineRange,
  parseLineRange,
  type LineRange,
} from "../src/ui/lines";

// Lines of context left above the first selected line when scrolling.
const CONTEXT_LINES = 4;

export function installLines(root: HTMLElement): void {
  // The page and hash last scrolled to, so a re-render does not scroll
  // again and a click (which sets it) does not scroll at all.
  let scrolledFor: string | null = null;
  let queued = false;

  const key = () => `${location.pathname}${location.search}${location.hash}`;

  const current = (): LineRange | null => {
    try {
      return parseLineRange(decodeURIComponent(location.hash.slice(1)));
    } catch {
      return null; // a malformed escape selects nothing
    }
  };

  const mark = () => {
    queued = false;
    // Another page or hash since the last scroll (a link away, a link
    // back): arriving there scrolls again.
    if (scrolledFor !== null && scrolledFor !== key()) scrolledFor = null;
    const range = current();
    const wanted = new Set<Element>();
    if (range !== null)
      for (let n = range.start; n <= range.end; n++) {
        const line = document.getElementById(`L${n}`);
        if (line === null) break;
        wanted.add(line);
      }
    for (const line of document.querySelectorAll(".line.selected"))
      if (!wanted.has(line)) line.classList.remove("selected");
    for (const line of wanted) line.classList.add("selected");
    const first = wanted.values().next().value;
    if (first === undefined || scrolledFor === key()) return;
    scrolledFor = key();
    scrollToLine(first);
  };

  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(mark);
  };

  // A click on a line number of a file view: select, never scroll. In
  // the capture phase, so it runs before the router's own link handler,
  // which leaves a click alone once its default is prevented.
  document.addEventListener(
    "click",
    (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey)
        return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest<HTMLAnchorElement>("div.diff.file a.ln");
      if (link === null) return;
      const clicked = parseLineRange(link.hash.slice(1));
      if (clicked === null) return;
      event.preventDefault();
      const range = clickLine(current(), clicked.start, event.shiftKey);
      // A shift-click would also select the text between the two lines.
      if (event.shiftKey) window.getSelection()?.removeAllRanges();
      const url = new URL(location.href);
      url.hash = formatLineRange(range);
      // Replaced, not pushed: picking lines is not a navigation, and Back
      // should leave the file, not step through every line clicked. The
      // router's own state is kept as it is.
      history.replaceState(history.state, "", url);
      scrolledFor = key();
      mark();
    },
    { capture: true },
  );

  new MutationObserver(queue).observe(root, { childList: true, subtree: true });
  // Back and forward arrive at an address again: scroll to it again.
  addEventListener("popstate", () => {
    scrolledFor = null;
    queue();
  });
  addEventListener("hashchange", queue);
  // A link to another line of the same page (a search result, a symbol)
  // changes only the hash, which pushState does not announce.
  document.addEventListener("click", () => setTimeout(queue, 0));
  queue();
}

// Scrolls so the line sits below the sticky header, with a few lines of
// the file above it to read it in.
function scrollToLine(line: Element): void {
  const header = document.querySelector<HTMLElement>("header.top");
  const offset = header?.getBoundingClientRect().height ?? 0;
  const height = line.getBoundingClientRect().height;
  const top =
    line.getBoundingClientRect().top +
    window.scrollY -
    offset -
    height * CONTEXT_LINES;
  window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
}
