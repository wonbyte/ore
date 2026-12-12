// GET /llms.txt: a map of ore for language models and coding agents, in
// the llms.txt convention (https://llmstxt.org): a title, a one-line
// summary, then sections of links with short notes.
//
// The links are of two kinds. ore's own documentation is the Markdown in
// ore's repository, wonbyte/ore on git.wonbyte.dev, read raw through the
// contents route: it describes the software, whichever instance serves
// this file. Everything else is this instance's API, under PUBLIC_URL.
// Routes that need a repository are named in notes, not linked.
// test/llms.test.ts checks that every link and every named route exists.
//
// The file is rendered from SECTIONS once per Worker instance; there is
// no llms-full.txt, since the API reference alone is over 200 KB.

import type { ApiHandler } from "./handlers";

// ore's repository, where its documentation lives.
export const DOCS_REPO = "https://git.wonbyte.dev/api/repos/wonbyte/ore";

type Target = { readonly doc: string } | { readonly api: string };

interface Entry {
  readonly title: string;
  readonly target: Target;
  readonly note: string;
}

const SUMMARY =
  "ore is a git forge on Cloudflare Workers: git over HTTPS and SSH, pull requests, reviews, issues, CI and a JSON API, all reached with personal access tokens.";

const INTRO = [
  "API calls send a personal access token as `Authorization: Bearer ore_...`; git sends the same token as its password. Errors are JSON, `{ error, reason, requestId }`.",
  "The documentation links are raw Markdown files in ore's own repository; the API links are this instance's.",
];

const SECTIONS: readonly (readonly [string, readonly Entry[]])[] = [
  [
    "Docs",
    [
      {
        title: "README",
        target: { doc: "README.md" },
        note: "what ore is, a quick start (create a repository, push, open a pull request, turn on CI) and using the API",
      },
      {
        title: "How ore works",
        target: { doc: "docs/how-it-works.md" },
        note: "every feature in depth: git, sign-in, pull requests, reviews, the merge queue, issues, CI, webhooks",
      },
      {
        title: "AGENTS.md",
        target: { doc: "AGENTS.md" },
        note: "for an agent changing ore itself: building, checking and landing a change",
      },
      {
        title: "Threat model",
        target: { doc: "THREAT-MODEL.md" },
        note: "who can attack ore, and the invariants that stop them",
      },
    ],
  ],
  [
    "API",
    [
      {
        title: "API reference",
        target: { doc: "docs/api.md" },
        note: "every endpoint, who may call it, and ore's limits",
      },
      {
        title: "The caller",
        target: { api: "/api/user" },
        note: "who a token names, and its scope",
      },
      {
        title: "Search",
        target: { api: "/api/search" },
        note: "repositories, code, issues and pull requests across everything the caller can read (`?q=`, `type=`)",
      },
      {
        title: "Explore",
        target: { api: "/api/explore" },
        note: "public repositories, 25 a page",
      },
    ],
  ],
  [
    "Auth",
    [
      {
        title: "Tokens",
        target: { doc: "docs/how-it-works.md" },
        note: 'section "Authentication and authorisation": a personal access token is `ore_<id>_<secret>` with a scope (`read`, `write` or `admin`) that caps the caller\'s role; give an agent the smallest scope it needs',
      },
      {
        title: "Your tokens",
        target: { api: "/api/user/tokens" },
        note: "list them; an admin-scoped token mints another with `POST`, never outliving itself",
      },
    ],
  ],
  [
    "Repositories",
    [
      {
        title: "Event feed",
        target: { doc: "docs/how-it-works.md" },
        note: 'section "Event feed": `GET /api/repos/{owner}/{name}/events?after=&wait=` returns pushes, pull request, check and issue events after a cursor, held up to 25 seconds, so an agent follows a repository with a loop of reads instead of polling',
      },
      {
        title: "Live event streams",
        target: { doc: "docs/how-it-works.md" },
        note: 'section "Event feed": `GET /api/repos/{owner}/{name}/events/stream` is the same feed as Server-Sent Events, and `GET /api/events` and `/api/events/stream` follow up to 20 repositories at once',
      },
      {
        title: "A repository's AGENTS.md",
        target: { doc: "docs/how-it-works.md" },
        note: 'section "AGENTS.md": `GET /api/repos/{owner}/{name}/agents-md` serves a repository\'s AGENTS.md from its default branch; read it before changing the repository',
      },
      {
        title: "Files",
        target: { doc: "docs/api.md" },
        note: "`GET /api/repos/{owner}/{name}/tree` and `GET /api/repos/{owner}/{name}/blob` list directories and read files at a ref",
      },
    ],
  ],
  [
    "MCP",
    [
      {
        title: "MCP server",
        target: { doc: "docs/api.md" },
        note: 'section "MCP": `{PUBLIC_URL}/mcp` is a remote MCP server (Streamable HTTP) taking the same Bearer token, or OAuth (discovery from its 401, client metadata documents or registration, PKCE) for clients that sign the user in; its tools call the JSON API, so a token reaches nothing through MCP it could not reach directly',
      },
    ],
  ],
  [
    "Git",
    [
      {
        title: "Clone and push",
        target: { doc: "README.md" },
        note: "section \"Quick start\": clone and push over HTTPS at `{PUBLIC_URL}/{owner}/{name}.git` with a token as the password, or over SSH with a key added in settings; a branch rule's refusal comes back as the push's reason",
      },
      {
        title: "Pull requests and the merge queue",
        target: { doc: "docs/how-it-works.md" },
        note: 'sections "Pull requests", "Auto-merge" and "Merge queue": push a branch, open a pull request with `POST /api/repos/{owner}/{name}/pulls`, and let checks and reviews gate the merge',
      },
    ],
  ],
];

export function linkOf(target: Target, base: string): string {
  return "doc" in target
    ? `${DOCS_REPO}/contents/${target.doc}`
    : `${base}${target.api}`;
}

export function renderLlmsTxt(base: string): string {
  const lines = [
    "# ore",
    "",
    `> ${SUMMARY}`,
    "",
    ...INTRO.flatMap((paragraph) => [paragraph, ""]),
  ];
  for (const [heading, entries] of SECTIONS) {
    lines.push(`## ${heading}`, "");
    for (const entry of entries)
      lines.push(
        `- [${entry.title}](${linkOf(entry.target, base)}): ${entry.note.replaceAll("{PUBLIC_URL}", base)}`,
      );
    lines.push("");
  }
  return lines.join("\n");
}

// Rendered from SECTIONS, not stored content.
let rendered: { readonly base: string; readonly map: string } | null = null;

// Public and the same for every caller, so shared caches may keep it.
export const llmsTxt: ApiHandler = async ({ env }) => {
  if (rendered === null || rendered.base !== env.PUBLIC_URL)
    rendered = { base: env.PUBLIC_URL, map: renderLlmsTxt(env.PUBLIC_URL) };
  return new Response(rendered.map, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
};
