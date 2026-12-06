// Limits the API enforces and the web UI's forms state, in a module of
// their own so the browser bundle needs nothing else from the catalog.

export const MAX_LABEL_NAME = 50;
export const MAX_LABEL_DESCRIPTION = 100;
export const MAX_SUGGESTIONS_PER_COMMIT = 50;
export const MAX_MILESTONE_TITLE = 100;
export const MAX_MILESTONE_DESCRIPTION = 250;
// Issues pinned above a repository's issues list.
export const MAX_PINNED_ISSUES = 3;
// The largest file blamed (bytes).
export const MAX_BLAME_BYTES = 512 * 1024;
// Saved replies: each user's canned responses for comment boxes.
export const MAX_SAVED_REPLIES = 30;
export const MAX_SAVED_REPLY_TITLE = 80;
export const MAX_SAVED_REPLY_BODY = 2000;
// The longest name a passkey may have.
export const MAX_PASSKEY_NAME = 64;
// Wiki pages: a title (one line), its text (UTF-8 bytes: a page and its
// revision are each one catalog value) and an edit's note.
export const MAX_WIKI_TITLE = 100;
export const MAX_WIKI_BODY_BYTES = 32 * 1024;
// A page's text as stored, JSON-encoded: quotes, backslashes and control
// characters take more room there, and a record must stay within
// MAX_VALUE_BYTES with the page's title and history beside it.
export const MAX_WIKI_BODY_STORED_BYTES = 56 * 1024;
export const MAX_WIKI_MESSAGE = 200;
export const MAX_WIKI_PAGES = 250;
// Revisions kept per page, newest last; older ones are deleted.
export const WIKI_REVISIONS = 30;
