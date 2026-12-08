// Code navigation: definitions told from uses by the shape of their line,
// and GET /api/repos/:owner/:name/symbols answering from the code index
// once it holds the commit asked about.

import { describe, expect, it } from "vitest";
import { definitionKind, findSymbol, isSymbol } from "../src/search/symbols";
import {
  basic,
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

describe("definitionKind", () => {
  it("knows TypeScript and JavaScript definitions", () => {
    const kind = (line: string) => definitionKind("a.ts", line, "parseRef");
    expect(kind("export function parseRef(text: string) {")).toBe("function");
    expect(kind("export async function parseRef<T>(x: T) {")).toBe("function");
    expect(kind("class parseRef extends Base {")).toBe("class");
    expect(kind("export const parseRef = (x) => x;")).toBe("variable");
    expect(kind("  parseRef(text: string): Ref {")).toBe("method");
    expect(kind("  private parseRef = async (x) => x;")).toBe("method");
    expect(definitionKind("a.ts", "interface RefOptions {", "RefOptions")).toBe(
      "interface",
    );
    expect(definitionKind("a.ts", "export type RefKind =", "RefKind")).toBe(
      "type",
    );
    // Uses.
    expect(kind("const ref = parseRef(text);")).toBeNull();
    expect(kind("  parseRef(text);")).toBeNull();
    expect(kind("import { parseRef } from './refs';")).toBeNull();
  });

  it("knows Python, Go and Rust definitions, and a generic shape elsewhere", () => {
    expect(
      definitionKind("m.py", "async def fetch_all(self):", "fetch_all"),
    ).toBe("function");
    expect(definitionKind("m.py", "class Fetcher(Base):", "Fetcher")).toBe(
      "class",
    );
    expect(definitionKind("m.py", "TIMEOUT = 30", "TIMEOUT")).toBe("variable");
    expect(definitionKind("m.py", "if TIMEOUT == 30:", "TIMEOUT")).toBeNull();
    expect(
      definitionKind(
        "x.go",
        "func (s *Server) Serve(ctx context.Context) error {",
        "Serve",
      ),
    ).toBe("function");
    expect(definitionKind("x.go", "type Server struct {", "Server")).toBe(
      "type",
    );
    expect(definitionKind("x.go", "\ts.Serve(ctx)", "Serve")).toBeNull();
    expect(definitionKind("x.rs", "pub fn serve<T>(x: T) {", "serve")).toBe(
      "function",
    );
    expect(definitionKind("x.rs", "pub(crate) struct Server {", "Server")).toBe(
      "type",
    );
    expect(definitionKind("x.rb", "def handle_request", "handle_request")).toBe(
      "definition",
    );
  });
});

describe("findSymbol", () => {
  it("splits definitions from whole-word uses", () => {
    const found = findSymbol(
      [
        {
          path: "src/refs.ts",
          content:
            "export function parseRef(text: string) {\n  return text;\n}\n",
        },
        {
          path: "src/use.ts",
          content:
            "import { parseRef } from './refs';\nconst a = parseRef('x');\nconst b = parseRefs('y');\n// ParseRef is not it\n",
        },
      ],
      "parseRef",
    );
    expect(found.definitions).toEqual([
      {
        path: "src/refs.ts",
        line: 1,
        text: "export function parseRef(text: string) {",
        kind: "function",
      },
    ]);
    expect(found.references.map((entry) => [entry.path, entry.line])).toEqual([
      ["src/use.ts", 1],
      ["src/use.ts", 2],
    ]);
    expect(found.truncated).toBe(false);
  });

  it("bounds the uses listed per file", () => {
    const content = Array.from({ length: 30 }, () => "callMe();").join("\n");
    const found = findSymbol([{ path: "a.ts", content }], "callMe");
    expect(found.references).toHaveLength(20);
    expect(found.truncated).toBe(true);
  });

  it("finds names ending in $ and survives odd extensions", () => {
    expect(
      definitionKind("a.ts", "export const state$ = new Subject();", "state$"),
    ).toBe("variable");
    expect(definitionKind("a.ts", "class Store$ {", "Store$")).toBe("class");
    // An extension that is an Object.prototype key is no language.
    expect(
      findSymbol(
        [{ path: "lib/x.constructor", content: "class parseRef {}\nparseRef" }],
        "parseRef",
      ).definitions,
    ).toHaveLength(1);
    expect(definitionKind("x.__proto__", "parseRef()", "parseRef")).toBeNull();
  });

  it("takes identifiers of three to a hundred characters", () => {
    expect(isSymbol("abc")).toBe(true);
    expect(isSymbol("$store")).toBe(true);
    expect(isSymbol("ab")).toBe(false);
    expect(isSymbol("a-b")).toBe(false);
    expect(isSymbol("1abc")).toBe(false);
    expect(isSymbol("x".repeat(101))).toBe(false);
  });
});

interface SymbolsAnswer {
  commit: string;
  indexed: boolean;
  definitions: { path: string; line: number; kind: string }[];
  references: { path: string; line: number }[];
}

async function makeRepo(
  owner: TestUser,
): Promise<{ repo: string; first: string }> {
  const name = await createRepo(owner, undefined, { visibility: "public" });
  const first = await simpleCommit("README.md", "hello\n", "first");
  const pushed = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
        first.objects,
        "report-status",
      ),
    },
  );
  await pushed.arrayBuffer();
  return { repo: `${owner.login}/${name}`, first: first.commitOid };
}

const text = (value: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(value)));

describe("GET /api/repos/:owner/:name/symbols", () => {
  it("answers from the code index once it holds the commit", async () => {
    const owner = await createUser();
    const { repo, first } = await makeRepo(owner);
    const fn = unique("load");
    const uploaded = await call("POST", `/api/repos/${repo}/upload`, {
      token: owner.token,
      body: {
        files: [
          {
            path: "src/load.ts",
            content: text(
              `export function ${fn}(id: string) {\n  return id;\n}\n`,
            ),
          },
          {
            path: "src/lib.rs",
            content: text(
              "macro_rules! shout_it { () => {} }\nfn run() { shout_it!(); }\n",
            ),
          },
          {
            path: "src/main.ts",
            content: text(`import { ${fn} } from "./load";\n${fn}("x");\n`),
          },
        ],
      },
    });
    expect(uploaded.status).toBe(201);
    const { commit } = (await uploaded.json()) as { commit: string };
    const found = await waitFor(async () => {
      const response = await call(
        "GET",
        `/api/repos/${repo}/symbols?name=${fn}`,
        { token: owner.token },
      );
      expect(response.status).toBe(200);
      const answer = (await response.json()) as SymbolsAnswer;
      return answer.indexed && answer.commit === commit ? answer : undefined;
    }, 30_000);
    expect(found.definitions).toEqual([
      expect.objectContaining({
        path: "src/load.ts",
        line: 1,
        kind: "function",
      }),
    ]);
    expect(found.references.map((entry) => [entry.path, entry.line])).toEqual([
      ["src/main.ts", 1],
      ["src/main.ts", 2],
    ]);

    // An older commit is not in the index: nothing is looked up.
    const older = await call(
      "GET",
      `/api/repos/${repo}/symbols?name=${fn}&ref=${first}`,
      { token: owner.token },
    );
    expect(await older.json()).toMatchObject({
      indexed: false,
      definitions: [],
      references: [],
    });

    // A name that is not an identifier is refused.
    expect(
      (
        await call("GET", `/api/repos/${repo}/symbols?name=a-b`, {
          token: owner.token,
        })
      ).status,
    ).toBe(422);

    // The file page links names and shows where one is defined.
    const html = await (
      await call("GET", `/${repo}/blob?path=src/main.ts&symbol=${fn}`)
    ).text();
    expect(html).toContain(`class="tok-function sym"`);
    expect(html).toContain(`symbol=${fn}`);
    expect(html).toContain("src/load.ts");
    expect(html).toContain("Definition");
    // A Rust macro call links to the macro's name, without its `!`.
    const rust = await (
      await call("GET", `/${repo}/blob?path=src/lib.rs`)
    ).text();
    expect(rust).toContain('symbol=shout_it"');
    expect(rust).toContain(">shout_it!</a>");
  });
});
