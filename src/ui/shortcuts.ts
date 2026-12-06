// Keyboard shortcuts: the table the help dialog lists, and how keys
// typed one after another make a shortcut ("g" then "i" is "g i").
//
// A shortcut acts on the element marked with it (data-hotkey="g i"): a
// link is followed, a field is focused, a form's summary is opened. So
// a shortcut only exists where its target does (no "c" without a create
// form, no "g a" outside a repository), and it goes where the page's own
// link goes. Import-free: the client and the server render share it.

export interface Shortcut {
  // Keys in order, separated by spaces: "g i", "/", "?".
  readonly keys: string;
  readonly label: string;
}

export interface ShortcutGroup {
  readonly title: string;
  readonly items: readonly Shortcut[];
}

export const SHORTCUTS: readonly ShortcutGroup[] = [
  {
    title: "Site",
    items: [
      { keys: "g h", label: "Go home" },
      { keys: "g e", label: "Go to Explore" },
      { keys: "g w", label: "Go to your work" },
      { keys: "g g", label: "Go to gists" },
      { keys: "s", label: "Search ore" },
      { keys: "Ctrl+K", label: "Open the command palette (Cmd+K on a Mac)" },
      { keys: "?", label: "Show keyboard shortcuts" },
    ],
  },
  {
    title: "Repository",
    items: [
      { keys: "g c", label: "Go to code" },
      { keys: "g p", label: "Go to pull requests" },
      { keys: "g i", label: "Go to issues" },
      { keys: "g a", label: "Go to CI" },
      { keys: "g y", label: "Go to activity" },
      { keys: "/", label: "Search files" },
    ],
  },
  {
    title: "Lists and forms",
    items: [
      { keys: "j", label: "Next item" },
      { keys: "k", label: "Previous item" },
      { keys: "c", label: "New issue, pull request or repository" },
      { keys: "Escape", label: "Close a form or this dialog" },
    ],
  },
];

// Keys that begin a two-key shortcut.
const PREFIXES: ReadonlySet<string> = new Set(["g"]);

// One key typed, given the prefix typed before it (or null): the
// shortcut it completes, if any, and the prefix now pending.
export function step(
  pending: string | null,
  key: string,
): { readonly shortcut: string | null; readonly pending: string | null } {
  if (pending !== null) return { shortcut: `${pending} ${key}`, pending: null };
  if (PREFIXES.has(key)) return { shortcut: null, pending: key };
  return { shortcut: key, pending: null };
}
