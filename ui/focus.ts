// Where focus goes when the client moves to another page. A full page
// load starts at the top of the document, but a client-side move only
// swaps what is inside <main>: the link that was followed is often gone,
// focus falls back to <body>, and a screen reader says nothing about the
// new page. So focus moves to <main> (the skip link's target, which takes
// focus without a visible ring), and once the new page has set its title,
// a polite live region reads it out, as a full page load would.
//
// Only a change of path counts: a filter or page number (the query) and a
// line link (the fragment) keep focus where the user put it.

const WAIT_MS = 2000;

export function installRouteFocus(): void {
  let path = location.pathname;
  const moved = () => {
    if (location.pathname === path) return;
    path = location.pathname;
    focusNewPage();
  };
  const push = history.pushState.bind(history);
  history.pushState = (...args: Parameters<History["pushState"]>) => {
    push(...args);
    moved();
  };
  addEventListener("popstate", moved);
  // The skip link: the client's router takes over links to the same
  // page and only scrolls, so focus is moved here (capture, before it).
  document.addEventListener(
    "click",
    (event) => {
      const link = (event.target as Element | null)?.closest?.("a.skip-link");
      const main = document.getElementById("main");
      if (link == null || main === null) return;
      event.preventDefault();
      event.stopPropagation();
      main.focus();
    },
    true,
  );
  // In the page before anything is said: a live region added at the
  // moment it speaks is often not read.
  announcer();
}

function announcer(): HTMLElement {
  let region = document.getElementById("route-announcer");
  if (region === null) {
    region = document.createElement("div");
    region.id = "route-announcer";
    region.className = "visually-hidden";
    region.setAttribute("aria-live", "polite");
    region.setAttribute("aria-atomic", "true");
    document.body.append(region);
  }
  return region;
}

function focusNewPage(): void {
  const main = document.getElementById("main");
  if (main === null) return;
  const title = document.title;
  const started = performance.now();
  requestAnimationFrame(() => {
    // The user has gone on to type somewhere: leave them there.
    if (!typing(document.activeElement)) main.focus({ preventScroll: true });
  });
  // The page sets its title once its data has loaded; until then, or
  // when it keeps the same title, the announcement waits WAIT_MS.
  const announce = () => {
    if (document.title === title && performance.now() - started < WAIT_MS) {
      requestAnimationFrame(announce);
      return;
    }
    say(document.title.replace(/ · ore$/, ""));
  };
  requestAnimationFrame(announce);
}

function say(text: string): void {
  const region = announcer();
  // Emptied first, so the same title twice is read twice.
  region.textContent = "";
  requestAnimationFrame(() => {
    region.textContent = text;
  });
}

function typing(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  return (
    element.isContentEditable ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement ||
    (element instanceof HTMLInputElement &&
      !["button", "submit", "reset", "checkbox", "radio"].includes(
        element.type,
      ))
  );
}
