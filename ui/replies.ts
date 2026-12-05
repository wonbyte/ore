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

// Replaces the selection with `text`, on a line of its own when the box
// already holds text before it, so the browser's undo can take it back.
export function insert(box: HTMLTextAreaElement, text: string): void {
  const start = box.selectionStart;
  const before = box.value.slice(0, start);
  const lead = before === "" || before.endsWith("\n") ? "" : "\n";
  box.focus();
  box.setRangeText(lead + text, start, box.selectionEnd, "end");
  box.dispatchEvent(new Event("input", { bubbles: true }));
}
