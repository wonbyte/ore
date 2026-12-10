// Rich diffs: the words a changed line changed are marked, and a changed
// image shows before and after, read by blob id.

import { describe, expect, it } from "vitest";
import { changedSpans, pairedLines } from "../src/ui/pages/PullChanges";
import { BASE, basic, call, createRepo, createUser } from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

const text = (value: string) => base64(new TextEncoder().encode(value));

async function cookieOf(token: string): Promise<string> {
  const response = await call("POST", "/login", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
    },
    rawBody: new URLSearchParams({ token }).toString(),
  });
  return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
}

describe("changed spans", () => {
  it("marks the words that changed", () => {
    expect(changedSpans("const total = 1;", "const count = 1;")).toEqual([
      [6, 11],
      [6, 11],
    ]);
    // Widened to whole words: "colour" to "color" is the word.
    const [before, after] = changedSpans("let colour = 1;", "let color = 1;")!;
    expect("let colour = 1;".slice(...before)).toBe("colour");
    expect("let color = 1;".slice(...after)).toBe("color");
    // Something added: an empty span on the old side.
    expect(changedSpans("call(a)", "call(a, b)")).toEqual([
      [6, 6],
      [6, 9],
    ]);
  });

  it("gives up on rewrites and on equal lines", () => {
    expect(changedSpans("same", "same")).toBeNull();
    expect(changedSpans("alpha beta", "gamma delta")).toBeNull();
    expect(changedSpans("x", "a much longer line of text x")).toBeNull();
  });

  it("keeps characters and words whole", () => {
    // Two emoji sharing their first half: the whole emoji is the change.
    const before = 'const icon = "a\u{1F600}b";';
    const after = 'const icon = "a\u{1F601}b";';
    const [old, now] = changedSpans(before, after)!;
    expect(before.slice(...old)).toBe("\u{1F600}");
    expect(after.slice(...now)).toBe("\u{1F601}");
    // A combining accent belongs to its word.
    const accent = changedSpans('name = "cafe\u0301"', 'name = "cafe\u0300"')!;
    expect('name = "cafe\u0301"'.slice(...accent[0])).toBe("cafe\u0301");
  });

  it("pairs removed lines with the added lines after them", () => {
    const lines = pairedLines(
      [
        "@@ -1,3 +1,3 @@",
        " keep",
        "-let a = 1;",
        "-let b = 2;",
        "+let a = 10;",
        "+let b = 20;",
        "+something new entirely",
      ].join("\n"),
    );
    expect(lines.map((line) => line.changed ?? null)).toEqual([
      null,
      null,
      [8, 9],
      [8, 9],
      [8, 10],
      [8, 10],
      null,
    ]);
  });
});

describe("rich diffs", () => {
  it("marks changed words and shows images before and after", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const first = await simpleCommit("README.md", "hi\n", "first");
    const pushed = await call("POST", `/${repo}.git/git-receive-pack`, {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
        first.objects,
        "report-status",
      ),
    });
    await pushed.arrayBuffer();
    expect(pushed.status).toBe(200);
    const upload = async (files: { path: string; content: string }[]) => {
      const response = await call("POST", `/api/repos/${repo}/upload`, {
        token: owner.token,
        body: { files },
      });
      expect(response.status, await response.clone().text()).toBe(201);
      return ((await response.json()) as { commit: string }).commit;
    };
    const png = (n: number) =>
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, n]);
    await upload([
      { path: "main.ts", content: text("const total = 1;\nexport {};\n") },
      { path: "logo.png", content: base64(png(1)) },
    ]);
    const changed = await upload([
      { path: "main.ts", content: text("const count = 1;\nexport {};\n") },
      { path: "logo.png", content: base64(png(2)) },
    ]);

    // The commit's files carry their blob ids.
    const detail = (await (
      await call("GET", `/api/repos/${repo}/commits/${changed}`, {
        token: owner.token,
      })
    ).json()) as {
      files: { path: string; oldOid?: string; newOid?: string }[];
    };
    const logo = detail.files.find((file) => file.path === "logo.png")!;
    expect(logo.oldOid).toMatch(/^[0-9a-f]{40}$/);
    expect(logo.newOid).toMatch(/^[0-9a-f]{40}$/);

    // A blob by id: an image by its path's extension, never run.
    const blob = await call(
      "GET",
      `/api/repos/${repo}/blobs/${logo.oldOid}?path=logo.png`,
    );
    expect(blob.status).toBe(200);
    expect(blob.headers.get("content-type")).toBe("image/png");
    expect(blob.headers.get("content-security-policy")).toContain("sandbox");
    expect(blob.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(png(1));
    // An SVG keeps its type (an <img> never runs its scripts, and opened
    // directly it is a sandboxed download); other names are opaque bytes.
    const svg = await call(
      "GET",
      `/api/repos/${repo}/blobs/${logo.oldOid}?path=logo.svg`,
    );
    await svg.arrayBuffer();
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(svg.headers.get("content-disposition")).toBe("attachment");
    const opaque = await call(
      "GET",
      `/api/repos/${repo}/blobs/${logo.oldOid}?path=logo.html`,
    );
    await opaque.arrayBuffer();
    expect(opaque.headers.get("content-type")).toBe("application/octet-stream");
    for (const [path, status] of [
      [`blobs/${"0".repeat(40)}`, 404],
      ["blobs/nope", 422],
    ] as const) {
      const response = await call("GET", `/api/repos/${repo}/${path}`);
      await response.arrayBuffer();
      expect(response.status, path).toBe(status);
    }

    // A private repository's blobs are never cached.
    const hidden = await call("PATCH", `/api/repos/${repo}`, {
      token: owner.token,
      body: { visibility: "private" },
    });
    await hidden.arrayBuffer();
    expect(hidden.status).toBe(200);
    const kept = await call(
      "GET",
      `/api/repos/${repo}/blobs/${logo.newOid}?path=logo.png`,
      { token: owner.token },
    );
    await kept.arrayBuffer();
    expect(kept.headers.get("cache-control")).toBe("no-store");

    // The commit page.
    const cookie = await cookieOf(owner.token);
    const page = await (
      await call("GET", `/${repo}/commit/${changed}`, { headers: { cookie } })
    ).text();
    expect(page).toMatch(/<mark class="ix">.*total.*<\/mark>/);
    expect(page).toMatch(/<mark class="ix">.*count.*<\/mark>/);
    expect(page).toContain(
      `src="/api/repos/${repo}/blobs/${logo.oldOid}?path=logo.png"`,
    );
    expect(page).toContain(
      `src="/api/repos/${repo}/blobs/${logo.newOid}?path=logo.png"`,
    );
    expect(page).toContain("<figcaption>Before</figcaption>");
  });

  it("keeps private blobs private", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const stranger = await createUser();
    const response = await call(
      "GET",
      `/api/repos/${owner.login}/${name}/blobs/${"a".repeat(40)}`,
      { token: stranger.token },
    );
    await response.arrayBuffer();
    expect(response.status).toBe(404);
  });
});
