// Releases: tags with notes and files, drafts for writers only.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

async function setup() {
  const [owner, writer, reader] = await Promise.all([
    createUser(),
    createUser(),
    createUser(),
  ]);
  const name = await createRepo(owner);
  for (const [user, role] of [
    [writer, "write"],
    [reader, "read"],
  ] as const)
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${user.login}`,
      { token: owner.token, body: { role } },
    );
  const made = await simpleCommit("a.txt", "a\n", "first");
  const pushed = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: made.commitOid }],
        made.objects,
        "report-status",
      ),
    },
  );
  await pushed.arrayBuffer();
  expect(pushed.status).toBe(200);
  return {
    owner,
    writer,
    reader,
    name,
    repo: `${owner.login}/${name}`,
    commit: made.commitOid,
  };
}

interface ReleaseView {
  id: string;
  tag: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  publishedAt: string | null;
  assets: { name: string; size: number; url: string }[];
}

describe("releases", () => {
  it("are made on a tag, created at a target if need be, one per tag", async () => {
    const { writer, reader, repo, commit } = await setup();
    const make = (body: unknown, user: TestUser = writer) =>
      call("POST", `/api/repos/${repo}/releases`, { token: user.token, body });
    expect((await make({ tag: "v1" })).status).toBe(422);
    expect((await make({ tag: "bad..tag", target: "main" })).status).toBe(422);
    expect((await make({ tag: "v1", target: "main" }, reader)).status).toBe(
      403,
    );
    const created = await make({
      tag: "v1",
      target: "main",
      body: "First **release**",
    });
    expect(created.status).toBe(201);
    const release = (await created.json()) as ReleaseView;
    expect(release).toMatchObject({
      tag: "v1",
      name: "v1",
      body: "First **release**",
      draft: false,
      prerelease: false,
      assets: [],
    });
    expect(release.publishedAt).not.toBeNull();
    // The tag now exists, at main.
    const tag = (await (
      await call("GET", `/api/repos/${repo}/tags/v1`, { token: reader.token })
    ).json()) as { oid?: string; commit?: { hash?: string } };
    expect(JSON.stringify(tag)).toContain(commit);
    expect((await make({ tag: "v1" })).status).toBe(409);
    // A release for an existing tag needs no target.
    expect(
      (
        await call("PUT", `/api/repos/${repo}/tags/v1-extra`, {
          token: writer.token,
          body: { target: "main" },
        })
      ).status,
    ).toBe(201);
    expect((await make({ tag: "v1-extra" })).status).toBe(201);
    // A tag that cannot be made leaves no release behind.
    expect(
      (await make({ tag: "v-bad", target: "no-such-branch" })).status,
    ).toBe(422);
    const tags = await call("GET", `/api/repos/${repo}/tags/v-bad`, {
      token: reader.token,
    });
    expect(tags.status).toBe(404);
    const latest = (await (
      await call("GET", `/api/repos/${repo}/releases/latest`, {
        token: reader.token,
      })
    ).json()) as ReleaseView;
    expect(latest.tag).toBe("v1-extra");
  });

  it("keep drafts to writers until published", async () => {
    const { writer, reader, repo, commit } = await setup();
    const draft = (await (
      await call("POST", `/api/repos/${repo}/releases`, {
        token: writer.token,
        body: { tag: "v2", target: "main", draft: true, name: "Two" },
      })
    ).json()) as ReleaseView;
    expect(draft.publishedAt).toBeNull();
    // A draft makes no tag that readers would see, and keeps the commit
    // its target named, not the branch name a writer could move.
    expect(draft).toMatchObject({ target: commit });
    const tag = () =>
      call("GET", `/api/repos/${repo}/tags/v2`, { token: writer.token }).then(
        (r) => r.status,
      );
    expect(await tag()).toBe(404);
    const list = async (user: TestUser) =>
      (
        (await (
          await call("GET", `/api/repos/${repo}/releases`, {
            token: user.token,
          })
        ).json()) as { releases: { id: string }[] }
      ).releases.map((r) => r.id);
    expect(await list(writer)).toEqual([draft.id]);
    expect(await list(reader)).toEqual([]);
    expect(
      (
        await call("GET", `/api/repos/${repo}/releases/${draft.id}`, {
          token: reader.token,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("GET", `/api/repos/${repo}/releases/latest`, {
          token: reader.token,
        })
      ).status,
    ).toBe(404);
    const published = (await (
      await call("PATCH", `/api/repos/${repo}/releases/${draft.id}`, {
        token: writer.token,
        body: { draft: false, body: "Notes" },
      })
    ).json()) as ReleaseView;
    expect(published).toMatchObject({
      draft: false,
      body: "Notes",
      name: "Two",
    });
    expect(published.publishedAt).not.toBeNull();
    expect(published).toMatchObject({ target: null });
    expect(await tag()).toBe(200);
    expect(await list(reader)).toEqual([draft.id]);
  });

  it("hold files that readers download, and delete them with the release", async () => {
    const { owner, writer, reader, repo, name } = await setup();
    const release = (await (
      await call("POST", `/api/repos/${repo}/releases`, {
        token: writer.token,
        body: { tag: "v3", target: "main" },
      })
    ).json()) as ReleaseView;
    const at = `/api/repos/${repo}/releases/${release.id}/assets`;
    const bytes = new TextEncoder().encode("binary-ish\u0000data");
    const upload = (asset: string, user: TestUser = writer) =>
      call("PUT", `${at}/${encodeURIComponent(asset)}`, {
        token: user.token,
        headers: {
          "content-type": "application/x-tar",
          "content-length": String(bytes.byteLength),
        },
        rawBody: bytes,
      });
    expect((await upload("x.tar", reader)).status).toBe(403);
    expect((await upload("a/b")).status).toBe(422);
    expect((await upload('a"b')).status).toBe(422);
    const put = await upload("ore x.tar");
    expect(put.status).toBe(201);
    expect(await put.json()).toMatchObject({
      name: "ore x.tar",
      size: bytes.byteLength,
      contentType: "application/x-tar",
    });
    const shown = (await (
      await call("GET", `/api/repos/${repo}/releases/${release.id}`, {
        token: reader.token,
      })
    ).json()) as ReleaseView;
    expect(shown.assets).toHaveLength(1);
    expect(shown.assets[0]!.url).toContain(
      `/releases/${release.id}/assets/ore%20x.tar`,
    );
    const download = await call("GET", `${at}/ore%20x.tar`, {
      token: reader.token,
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''ore%20x.tar",
    );
    expect(download.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
    // The repository is private: no shared cache keeps it.
    expect(download.headers.get("cache-control")).toBe("private, no-store");
    expect(JSON.stringify(shown)).not.toContain('"key"');
    // Replacing keeps one asset of the name, and one stored file.
    expect((await upload("ore x.tar")).status).toBe(201);
    // An upload without a length is refused before anything is stored.
    expect(
      (
        await call("PUT", `${at}/nolength.bin`, {
          token: writer.token,
          headers: { "content-type": "application/octet-stream" },
        })
      ).status,
    ).toBe(400);
    expect((await upload("second.bin")).status).toBe(201);
    expect(
      (await call("DELETE", `${at}/second.bin`, { token: writer.token }))
        .status,
    ).toBe(204);
    expect(
      (await call("GET", `${at}/second.bin`, { token: reader.token })).status,
    ).toBe(404);
    const prefix = `repos/${artifactsRepoName(owner.login, name)}/`;
    const stored = async () =>
      (await env.LFS.list({ prefix })).objects.filter((o) =>
        o.key.includes(`/releases/${release.id}/`),
      ).length;
    expect(await stored()).toBe(1);
    expect(
      (
        await call("DELETE", `/api/repos/${repo}/releases/${release.id}`, {
          token: writer.token,
        })
      ).status,
    ).toBe(204);
    expect(await stored()).toBe(0);
    expect(
      (await call("GET", `${at}/ore%20x.tar`, { token: reader.token })).status,
    ).toBe(404);
  });
});

describe("the release pages", () => {
  it("make, edit, upload to and delete a release through forms", async () => {
    const { writer, reader, repo } = await setup();
    const FORM = "application/x-www-form-urlencoded";
    const signIn = async (user: TestUser) => {
      const login = await call("POST", "/login", {
        headers: { "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ token: user.token }).toString(),
      });
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
      const { csrf } = (await (
        await call("GET", "/api/session", { headers: { cookie } })
      ).json()) as { csrf: string };
      return { cookie, csrf };
    };
    const browser = await signIn(writer);
    const post = (path: string, fields: Record<string, string>) =>
      call("POST", path, {
        headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
        rawBody: new URLSearchParams({
          csrf: browser.csrf,
          ...fields,
        }).toString(),
      });
    const made = await post(`/${repo}/releases`, {
      tag: "v9",
      target: "main",
      name: "",
      body: "Notes <b>here</b>",
      draft: "on",
    });
    expect(made.status).toBe(303);
    const location = made.headers.get("location")!;
    const id = location.split("/").pop()!;
    expect(location).toBe(`/${repo}/releases/${id}`);
    expect(
      (
        await post(`/${repo}/releases`, { tag: "v9", target: "main" })
      ).headers.get("location"),
    ).toBe(`/${repo}/releases/new?error=release-exists`);
    // A draft: the writer's list shows it, the reader's does not.
    const page = (cookie: string, path: string) =>
      call("GET", path, { headers: { cookie } }).then((r) => r.text());
    expect(await page(browser.cookie, `/${repo}/releases`)).toContain("draft");
    const readerBrowser = await signIn(reader);
    expect(await page(readerBrowser.cookie, `/${repo}/releases`)).toContain(
      "No releases yet.",
    );
    // Publish it.
    expect(
      (
        await post(`/${repo}/releases/${id}/edit`, {
          name: "Nine",
          body: "Notes",
          prerelease: "on",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/releases/${id}?done=saved`);
    // Upload a file as a multipart form.
    const multipart = new FormData();
    multipart.set("csrf", browser.csrf);
    multipart.set(
      "file",
      new File([new TextEncoder().encode("zip!")], "ore.zip", {
        type: "application/zip",
      }),
    );
    const request = new Request("http://x", {
      method: "POST",
      body: multipart,
    });
    const raw = await request.arrayBuffer();
    // Browsers send a length; without one the upload is refused.
    const send = (length?: number) =>
      call("POST", `/${repo}/releases/${id}/assets`, {
        headers: {
          "content-type": request.headers.get("content-type")!,
          origin: BASE,
          cookie: browser.cookie,
          ...(length === undefined ? {} : { "content-length": String(length) }),
        },
        rawBody: raw,
      });
    expect((await send()).headers.get("location")).toBe(
      `/${repo}/releases/${id}?error=invalid`,
    );
    const uploaded = await send(raw.byteLength);
    expect(uploaded.headers.get("location")).toBe(
      `/${repo}/releases/${id}?done=uploaded`,
    );
    const shown = await page(readerBrowser.cookie, `/${repo}/releases/${id}`);
    expect(shown).toContain("Nine");
    expect(shown).toContain("prerelease");
    expect(shown).toContain(`/releases/${id}/assets/ore.zip`);
    expect(shown).not.toContain("Delete release");
    const writerView = await page(browser.cookie, `/${repo}/releases/${id}`);
    expect(writerView).toContain('enctype="multipart/form-data"');
    expect(writerView).toContain("Delete release");
    // A wrong CSRF token uploads nothing.
    const forged = new FormData();
    forged.set("csrf", "nope");
    forged.set("file", new File(["x"], "x.bin"));
    const forgedRequest = new Request("http://x", {
      method: "POST",
      body: forged,
    });
    const forgedRaw = await forgedRequest.arrayBuffer();
    expect(
      (
        await call("POST", `/${repo}/releases/${id}/assets`, {
          headers: {
            "content-type": forgedRequest.headers.get("content-type")!,
            origin: BASE,
            cookie: browser.cookie,
            "content-length": String(forgedRaw.byteLength),
          },
          rawBody: forgedRaw,
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/releases/${id}?error=expired`);
    expect(
      (
        await post(`/${repo}/releases/${id}/assets/ore.zip/delete`, {})
      ).headers.get("location"),
    ).toBe(`/${repo}/releases/${id}?done=asset-deleted`);
    expect(
      (await post(`/${repo}/releases/${id}/delete`, {})).headers.get(
        "location",
      ),
    ).toBe(`/${repo}/releases?done=deleted`);
  });
});
