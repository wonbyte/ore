// Saved replies in the browser: a menu item (src/ui/pages/SavedRepliesMenu.ts)
// puts its reply into the comment box it names, in place of what is
// selected there, then closes the menu and leaves the cursor after it.

export function installSavedReplies(): void {
  addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const item = target.closest<HTMLElement>("[data-insert-reply]");
    if (item === null) return;
    const box = document.getElementById(item.dataset["insertReply"] ?? "");
    if (!(box instanceof HTMLTextAreaElement)) return;
    event.preventDefault();
    insert(box, item.dataset["reply"] ?? "");
    const menu = item.closest("details");
    if (menu !== null) menu.open = false;
  });
}

// Replaces the selection with `text`, on lines of its own. Typed in as
// text where the browser can (so its undo takes it back), else set.
export function insert(box: HTMLTextAreaElement, text: string): void {
  const start = box.selectionStart;
  const end = box.selectionEnd;
  const before = box.value.slice(0, start);
  const after = box.value.slice(end);
  const lead = before === "" || before.endsWith("\n") ? "" : "\n";
  const trail = after === "" || after.startsWith("\n") ? "" : "\n";
  const typed = lead + text + trail;
  box.focus();
  // execCommand is deprecated but still the only way into the undo
  // history; it answers false where it does nothing.
  const done =
    typeof document.execCommand === "function" &&
    document.execCommand("insertText", false, typed);
  if (!done) {
    box.setRangeText(typed, start, end, "end");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }
}
