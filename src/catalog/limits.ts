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
