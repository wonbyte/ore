// Limits the API enforces and the web UI's forms state, in a module of
// their own so the browser bundle needs nothing else from the catalog.

export const MAX_LABEL_NAME = 50;
// Invitations not yet used or expired, across the whole site.
export const MAX_PENDING_INVITES = 200;
export const INVITE_DAYS = 7;
export const MAX_INVITE_NOTE = 200;
// How long a used or expired invitation is kept, to show who joined.
export const INVITE_KEEP_MS = 30 * 86_400_000;
export const MAX_LABEL_DESCRIPTION = 100;
export const MAX_SUGGESTIONS_PER_COMMIT = 50;
export const MAX_MILESTONE_TITLE = 100;
export const MAX_MILESTONE_DESCRIPTION = 250;
// Project boards: a repository's projects, each a few columns of cards.
// A board is one catalog value, so its notes are kept short.
export const MAX_PROJECTS_PER_REPO = 50;
export const MAX_PROJECT_TITLE = 100;
export const MAX_PROJECT_DESCRIPTION = 250;
export const MAX_PROJECT_COLUMNS = 10;
export const MAX_PROJECT_COLUMN_NAME = 50;
export const MAX_PROJECT_CARDS = 200;
export const MAX_PROJECT_NOTE = 280;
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
// Discussions: a title (one line), its opening post and each comment
// (UTF-8 bytes), comments and replies per discussion, and upvoters.
export const MAX_DISCUSSION_TITLE = 256;
export const MAX_DISCUSSION_BODY_BYTES = 32 * 1024;
// The opening post as stored, JSON-encoded (as MAX_WIKI_BODY_STORED_BYTES).
export const MAX_DISCUSSION_BODY_STORED_BYTES = 56 * 1024;
export const MAX_DISCUSSION_COMMENT_BYTES = 8 * 1024;
export const MAX_DISCUSSION_COMMENTS = 1000;
// Replies under one top-level comment, so a thread reads in one page.
export const MAX_DISCUSSION_REPLIES = 100;
// Upvoters' logins are one value: 900 of the longest (63 characters, with
// quotes and a comma) stay under MAX_VALUE_BYTES.
export const MAX_DISCUSSION_UPVOTES = 900;
// The kinds of discussion, in the order they are offered. Only writers
// start announcements; only Q&A has answers.
export const DISCUSSION_CATEGORIES = [
  "general",
  "q-a",
  "ideas",
  "announcements",
] as const;
export type DiscussionCategory = (typeof DISCUSSION_CATEGORIES)[number];

// Gists: a user's snippets of one or more files.
export const MAX_GISTS_PER_USER = 100;
export const MAX_GIST_FILES = 10;
export const MAX_GIST_FILE_NAME = 100;
export const MAX_GIST_DESCRIPTION = 256;
// All of a gist's files together, as typed.
export const MAX_GIST_BYTES = 40 * 1024;
// All of a gist's files together as stored, JSON-encoded: quotes,
// backslashes and control characters grow when escaped.
export const MAX_GIST_STORED_BYTES = 52 * 1024;
// How many earlier versions of a gist keep their files.
export const GIST_REVISIONS = 10;
