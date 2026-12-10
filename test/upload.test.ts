// Uploading files: several files of any kind, into a directory of a
// branch, as one commit, from the API and from the web page's form.

import { describe, expect, it } from "vitest";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

async function repoWithReadme(owner: TestUser): Promise<string> {
  const name = await createRepo(owner);
  const first = await simpleCommit("README.md", "hi\n", "first");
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
  expect(pushed.status).toBe(200);
  return `${owner.login}/${name}`;
}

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

describe("file uploads", () => {
  it("commits several files, binary ones too, from the API", async () => {
    const owner = await createUser();
    const repo = await repoWithReadme(owner);
    const binary = new Uint8Array([0, 255, 1, 254, 0, 137, 80, 78, 71]);
    const upload = (body: unknown) =>
      call("POST", `/api/repos/${repo}/upload`, { token: owner.token, body });
    const made = await upload({
      dir: "assets",
      files: [
        { path: "logo.png", content: base64(binary) },
        {
          path: "notes/read me.txt",
          content: base64(new TextEncoder().encode("hello\n")),
        },
      ],
    });
    expect(made.status, await made.clone().text()).toBe(201);
    expect(await made.json()).toMatchObject({
      branch: "main",
      dir: "assets",
      paths: ["assets/logo.png", "assets/notes/read me.txt"],
    });
    const raw = await call(
      "GET",
      `/api/repos/${repo}/contents/assets/logo.png`,
      { token: owner.token },
    );
    expect(new Uint8Array(await raw.arrayBuffer())).toEqual(binary);
    const log = (await (
      await call("GET", `/api/repos/${repo}/commits?ref=main`, {
        token: owner.token,
      })
    ).json()) as { commits: { message: string }[] };
    expect(log.commits[0]!.message.trim()).toBe("Upload 2 files to assets");

    // Uploading it again replaces it; the same bytes change nothing.
    expect(
      (
        await upload({
          files: [{ path: "assets/logo.png", content: base64(binary) }],
        })
      ).status,
    ).toBe(422);
    const replaced = await upload({
      message: "New logo",
      files: [
        { path: "assets/logo.png", content: base64(new Uint8Array([7])) },
      ],
    });
    expect(replaced.status).toBe(201);

    // Refused: a file where a directory is, git's own directory, the same
    // path twice, no files, bad base64, and a branch that does not exist.
    for (const body of [
      { files: [{ path: "assets", content: base64(binary) }] },
      { files: [{ path: "README.md/x", content: base64(binary) }] },
      { files: [{ path: ".git/config", content: base64(binary) }] },
      {
        files: [
          { path: "a", content: "" },
          { path: "a", content: "" },
        ],
      },
      {
        files: [
          { path: "x", content: "" },
          { path: "x/y", content: "" },
        ],
      },
      { files: [] },
      { files: [{ path: "a", content: "%%%" }] },
      { dir: "../up", files: [{ path: "a", content: "" }] },
    ]) {
      const response = await upload(body);
      expect(response.status, JSON.stringify(body)).toBe(422);
    }
    expect(
      (await upload({ branch: "nope", files: [{ path: "a", content: "" }] }))
        .status,
    ).toBe(404);

    // Writers only.
    const reader = await createUser();
    expect(
      (
        await call("POST", `/api/repos/${repo}/upload`, {
          token: reader.token,
          body: { files: [{ path: "x", content: "" }] },
        })
      ).status,
    ).toBe(404);
  });

  it("takes files from the upload form", async () => {
    const owner = await createUser();
    const repo = await repoWithReadme(owner);
    const cookie = await cookieOf(owner.token);
    const page = await (
      await call("GET", `/${repo}/upload?dir=docs`, { headers: { cookie } })
    ).text();
    expect(page).toContain('enctype="multipart/form-data"');
    expect(page).toContain("Commit to main");
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "";
    expect(csrf).not.toBe("");
    // The tree links to it.
    const tree = await (
      await call("GET", `/${repo}/tree`, { headers: { cookie } })
    ).text();
    expect(tree).toContain(`href="/${repo}/upload"`);

    const form = new FormData();
    form.set("csrf", csrf);
    form.set("branch", "main");
    form.set("dir", "docs");
    form.set("message", "");
    form.append("files", new File(["# Guide\n"], "guide.md"));
    form.append("files", new File([new Uint8Array([1, 2, 0])], "data.bin"));
    // The form posts to the page's own address.
    const action = /<form[^>]*action="([^"]+)"[^>]*multipart/.exec(page)?.[1];
    expect(action?.replaceAll("&amp;", "&")).toBe(`/${repo}/upload?dir=docs`);
    const post = async (signedIn = true) => {
      // As a browser sends it: multipart, with its length.
      const body = new Response(form);
      const bytes = new Uint8Array(await body.arrayBuffer());
      return call("POST", `/${repo}/upload?ref=main&dir=docs`, {
        headers: {
          ...(signedIn ? { cookie } : {}),
          origin: BASE,
          "content-type": body.headers.get("content-type") ?? "",
          "content-length": String(bytes.byteLength),
        },
        rawBody: bytes,
      });
    };
    const posted = await post();
    expect(posted.status).toBe(303);
    expect(posted.headers.get("location")).toBe(
      `/${repo}/tree?ref=main&path=docs`,
    );
    const guide = await call(
      "GET",
      `/api/repos/${repo}/contents/docs/guide.md`,
      {
        token: owner.token,
      },
    );
    expect(await guide.text()).toBe("# Guide\n");

    // The same files again: nothing to commit, said on the page.
    const refused = await post();
    expect(refused.headers.get("location")).toBe(
      `/${repo}/upload?ref=main&dir=docs&error=upload-unchanged`,
    );
    // Signed out, a sign-in comes back to the same branch and directory.
    expect((await post(false)).headers.get("location")).toBe(
      `/login?next=${encodeURIComponent(`/${repo}/upload?ref=main&dir=docs`)}`,
    );
  });
});
