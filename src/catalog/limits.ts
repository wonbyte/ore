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
