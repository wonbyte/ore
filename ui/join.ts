// The join page (src/ui/pages/Join.ts): an invitation link carries its
// code in the fragment, which browsers never send to a server. This puts
// the code in the form, takes it out of the address bar (and so out of
// history and of anything the person copies from it), and asks ore who
// sent it.

const PATTERN = /^inv_[a-z0-9]{16}_[a-z0-9]{40}$/;

interface Check {
  readonly valid: boolean;
  readonly invitedBy?: string | null;
  readonly org?: string | null;
}

// Installed once; the join page may be reached later by in-page
// navigation, so the code field is found when it is used.
export function installJoin(): void {
  let asked = "";
  const check = async (field: HTMLInputElement) => {
    const status = document.querySelector<HTMLElement>("[data-invite-status]");
    const token = field.value.trim();
    if (token === asked || !PATTERN.test(token) || status === null) return;
    asked = token;
    try {
      const response = await fetch("/api/join/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ token }),
      });
      if (!response.ok || token !== field.value.trim()) return;
      const answer = (await response.json()) as Check;
      status.textContent = !answer.valid
        ? "This invitation cannot be used: it may have expired, been used or been revoked."
        : `${
            answer.invitedBy == null
              ? "You were invited to ore"
              : `${answer.invitedBy} invited you to ore`
          }${answer.org == null ? "" : ` and to the ${answer.org} organisation`}. Pick a username to join.`;
      status.classList.toggle("error", !answer.valid);
    } catch {
      // The form still works; the server checks the invitation again.
    }
  };
  addEventListener("change", (event) => {
    const field = event.target;
    if (field instanceof HTMLInputElement && field.id === "join-token")
      void check(field);
  });
  // An invitation link opens the page directly, with its code after #.
  if (location.pathname !== "/join") return;
  const field = document.getElementById("join-token");
  if (!(field instanceof HTMLInputElement)) return;
  const fromLink = location.hash.slice(1);
  if (PATTERN.test(fromLink)) {
    field.value = fromLink;
    history.replaceState(
      history.state,
      "",
      location.pathname + location.search,
    );
  }
  void check(field);
}
