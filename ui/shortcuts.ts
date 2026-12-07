// Keyboard shortcuts in the browser (the table and key sequences are in
// src/ui/shortcuts.ts). Keys typed into a field are the field's, except
// Escape; a modifier (Ctrl, Alt, Meta) leaves the key to the browser.

import { step } from "../src/ui/shortcuts";

// How long a prefix ("g") waits for its second key.
const PREFIX_MS = 1500;
// Keys pressed on their way to another key: they neither make nor cancel
// a shortcut.
const MODIFIERS: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "CapsLock",
]);
// Inputs whose keys are not text: a shortcut still works from them.
const NOT_TEXT: ReadonlySet<string> = new Set([
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "file",
  "color",
  "range",
  "image",
]);

export function installShortcuts(): void {
  let pending: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (MODIFIERS.has(event.key)) return;
    // The help dialog is modal: the page behind it takes no shortcut, and
    // Escape is left to the dialog, which closes itself.
    if (helpOpen()) {
      pending = null;
      return;
    }
    if (event.key === "Escape") {
      if (escape()) event.preventDefault();
      pending = null;
      return;
    }
    if (typing(event.target)) return;
    // Caps Lock gives "G" for g; Shift is part of the key ("?").
    const key =
      !event.shiftKey && /^[A-Z]$/.test(event.key)
        ? event.key.toLowerCase()
        : event.key;
    const next = step(pending, key);
    clearTimeout(timer);
    pending = next.pending;
    if (pending !== null) {
      timer = setTimeout(() => (pending = null), PREFIX_MS);
      event.preventDefault();
      return;
    }
    if (next.shortcut !== null && run(next.shortcut)) event.preventDefault();
  });
  // The footer's button, and the hint it carries, need this script.
  document.documentElement.classList.add("js");
  addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("[data-show-shortcuts]")) showHelp();
    // A dialog's Close button, or a click on its backdrop (which lands on
    // the dialog element itself, outside its content), closes it.
    const dialog = target.closest("dialog");
    if (
      dialog !== null &&
      dialog.open &&
      (target.closest("[data-close-dialog]") !== null ||
        (target === dialog && outside(dialog, event)))
    )
      dialog.close();
  });
}

function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    (target instanceof HTMLInputElement && !NOT_TEXT.has(target.type)) ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
}

// Whether a click on a dialog element fell on its backdrop: outside the
// box its content draws (padding counts as inside).
function outside(dialog: HTMLDialogElement, event: MouseEvent): boolean {
  const box = dialog.getBoundingClientRect();
  return (
    event.clientX < box.left ||
    event.clientX > box.right ||
    event.clientY < box.top ||
    event.clientY > box.bottom
  );
}

function helpOpen(): boolean {
  const dialog = document.getElementById("shortcuts");
  return dialog instanceof HTMLDialogElement && dialog.open;
}

function run(shortcut: string): boolean {
  if (shortcut === "?") return showHelp();
  if (shortcut === "j") return move(1);
  if (shortcut === "k") return move(-1);
  const target = document.querySelector<HTMLElement>(
    `[data-hotkey="${CSS.escape(shortcut)}"]`,
  );
  if (target !== null) return act(target);
  // "/" outside the search page goes to it.
  if (shortcut === "/") {
    const href = document
      .querySelector("[data-search-href]")
      ?.getAttribute("data-search-href");
    if (href) return follow(href);
  }
  return false;
}

export function act(target: HTMLElement): boolean {
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    target.focus();
    target.select();
    return true;
  }
  if (target.tagName === "SUMMARY") {
    const details = target.parentElement;
    if (details instanceof HTMLDetailsElement && !details.open) target.click();
    details
      ?.querySelector<HTMLElement>("input:not([type=hidden]), textarea, select")
      ?.focus();
    return true;
  }
  // A link: clicked, so the router follows it in the page.
  target.click();
  return true;
}

export function follow(href: string): boolean {
  const link = document.createElement("a");
  link.href = href;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  return true;
}

// A row's title link: its first link after any label badges.
const ROW_LINK = "a[href]:not(.label)";

// j and k: focus the next or previous row of the page's list, at its
// first link, so Enter opens it.
function move(by: number): boolean {
  const rows = [
    // Lists of issues and repositories (ul), commits and events (ol).
    ...document.querySelectorAll<HTMLElement>("main .list > li"),
  ].filter((row) => row.querySelector(ROW_LINK) !== null);
  if (rows.length === 0) return false;
  const current = rows.findIndex((row) => row.contains(document.activeElement));
  const index =
    current === -1
      ? by > 0
        ? 0
        : rows.length - 1
      : Math.min(rows.length - 1, Math.max(0, current + by));
  const row = rows[index]!;
  row.querySelector<HTMLElement>(ROW_LINK)?.focus();
  row.scrollIntoView({ block: "nearest" });
  return true;
}

function showHelp(): boolean {
  const dialog = document.getElementById("shortcuts");
  if (!(dialog instanceof HTMLDialogElement)) return false;
  if (!dialog.open) dialog.showModal();
  return true;
}

// Escape (the help dialog closes itself): the open form panel the focus
// is in closes, its summary taking the focus back; with the focus in no
// field, the open panel does. A field elsewhere keeps its Escape.
function escape(): boolean {
  const active = document.activeElement;
  const open =
    active?.closest<HTMLDetailsElement>("details.new[open]") ??
    (typing(active)
      ? null
      : document.querySelector<HTMLDetailsElement>("details.new[open]"));
  if (open === null) return false;
  open.open = false;
  open.querySelector<HTMLElement>("summary")?.focus();
  return true;
}
