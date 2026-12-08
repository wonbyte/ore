// The npm registry: publishes as npm sends them, packuments and tarballs
// read back with the linked repository's access, immutable versions and
// dist-tags.

import { describe, expect, it } from "vitest";
import { call, createRepo, createUser, type TestUser } from "./helpers/api";

async function sha(algorithm: string, bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
}

function b64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

// A publish body as `npm publish` sends it.
async function publishBody(
  name: string,
  version: string,
  extra: Record<string, unknown> = {},
  bytes = new TextEncoder().encode(`tarball of ${name}@${version}`),
) {
  const integrity = `sha512-${b64(await sha("SHA-512", bytes))}`;
  return {
    _id: name,
    name,
    "dist-tags": { latest: version },
    versions: {
      [version]: {
        name,
        version,
        description: "A test package",
        readme: "# Hello",
        dist: { integrity, tarball: "http://example.invalid/x.tgz" },
        ...extra,
      },
    },
    _attachments: {
      [`${name}-${version}.tgz`]: {
        content_type: "application/octet-stream",
        data: b64(bytes),
        length: bytes.length,
      },
    },
  };
}

function npm(
  method: string,
  path: string,
  user: TestUser | null,
  body?: unknown,
) {
  return call(method, `/api/npm/${path}`, {
    ...(user === null ? {} : { token: user.token }),
    ...(body !== undefined ? { body } : {}),
  });
}

const encoded = (name: string) => name.replace("/", "%2f");

describe("npm registry", () => {
  it("publishes, serves and keeps versions", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "public" });
    const name = `@${owner.login}/${repo}`;
    const published = await npm(
      "PUT",
      encoded(name),
      owner,
      await publishBody(name, "1.0.0"),
    );
    expect(published.status).toBe(201);

    // Anyone reads a public repository's package.
    const doc = (await (await npm("GET", encoded(name), null)).json()) as {
      "dist-tags": Record<string, string>;
      versions: Record<
        string,
        { dist: { tarball: string; integrity: string; shasum: string } }
      >;
      readme: string;
      repository: { url: string };
    };
    expect(doc["dist-tags"]).toEqual({ latest: "1.0.0" });
    expect(doc.readme).toBe("# Hello");
    expect(doc.repository.url).toContain(`/${owner.login}/${repo}.git`);
    const dist = doc.versions["1.0.0"]!.dist;
    expect(dist.tarball).toContain(`/api/npm/${name}/-/${repo}-1.0.0.tgz`);
    const tarball = await call("GET", new URL(dist.tarball).pathname);
    expect(tarball.status).toBe(200);
    expect(await tarball.text()).toBe(`tarball of ${name}@1.0.0`);
    // The unencoded form answers too.
    expect((await npm("GET", name, null)).status).toBe(200);

    // A version is never published over.
    expect(
      (
        await npm(
          "PUT",
          encoded(name),
          owner,
          await publishBody(
            name,
            "1.0.0",
            {},
            new TextEncoder().encode("different"),
          ),
        )
      ).status,
    ).toBe(403);

    // A next tag, then moved and removed.
    const beta = await publishBody(name, "2.0.0-beta.1");
    beta["dist-tags"] = { next: "2.0.0-beta.1" } as never;
    expect((await npm("PUT", encoded(name), owner, beta)).status).toBe(201);
    expect(
      await (
        await npm("GET", `-/package/${encoded(name)}/dist-tags`, null)
      ).json(),
    ).toEqual({ latest: "1.0.0", next: "2.0.0-beta.1" });
    expect(
      (
        await npm(
          "PUT",
          `-/package/${encoded(name)}/dist-tags/stable`,
          owner,
          "1.0.0",
        )
      ).status,
    ).toBe(200);
    expect(
      await (
        await npm("DELETE", `-/package/${encoded(name)}/dist-tags/next`, owner)
      ).json(),
    ).toEqual({ latest: "1.0.0", stable: "1.0.0" });
    expect(
      (
        await npm(
          "DELETE",
          `-/package/${encoded(name)}/dist-tags/latest`,
          owner,
        )
      ).status,
    ).toBe(422);

    // The repository's page lists it, with how to install it.
    const page = await (
      await call("GET", `/${owner.login}/${repo}/packages`)
    ).text();
    expect(page).toContain(`npm install ${name}`);
    expect(page).toContain("latest 1.0.0");
    expect(page).toContain(`@${owner.login}:registry=`);
    expect(page).not.toContain("_authToken=npm_");

    expect(await (await npm("GET", "-/whoami", owner)).json()).toEqual({
      username: owner.login,
    });
  });

  it("takes its repository's access", async () => {
    const owner = await createUser();
    const reader = await createUser();
    const stranger = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "private" });
    await call(
      "PUT",
      `/api/repos/${owner.login}/${repo}/collaborators/${reader.login}`,
      { token: owner.token, body: { role: "read" } },
    );
    // Named by package.json's repository, not by the package's name.
    const name = `@${owner.login}/tools`;
    expect(
      (
        await npm(
          "PUT",
          encoded(name),
          owner,
          await publishBody(name, "0.1.0", {
            repository: {
              type: "git",
              url: `git+https://ore.test/${owner.login}/${repo}.git`,
            },
          }),
        )
      ).status,
    ).toBe(201);
    expect((await npm("GET", encoded(name), reader)).status).toBe(200);
    expect((await npm("GET", encoded(name), stranger)).status).toBe(404);
    expect((await npm("GET", encoded(name), null)).status).toBe(401);
    // Readers do not publish.
    expect(
      (
        await npm(
          "PUT",
          encoded(name),
          reader,
          await publishBody(name, "0.2.0"),
        )
      ).status,
    ).toBe(403);
    // Another owner's scope is not theirs.
    const theirs = `@${owner.login}/${repo}`;
    expect(
      (
        await npm(
          "PUT",
          encoded(theirs),
          stranger,
          await publishBody(theirs, "1.0.0"),
        )
      ).status,
    ).toBe(404);
  });

  it("refuses a tarball that does not match, and unscoped names", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner);
    const name = `@${owner.login}/${repo}`;
    const body = await publishBody(name, "1.0.0");
    (body.versions["1.0.0"]!.dist as { integrity: string }).integrity =
      "sha512-AAAA";
    expect((await npm("PUT", encoded(name), owner, body)).status).toBe(422);
    expect((await npm("GET", "left-pad", null)).status).toBe(404);
    expect(
      (
        await npm(
          "PUT",
          encoded(name),
          owner,
          await publishBody(name, "not-semver"),
        )
      ).status,
    ).toBe(422);
  });

  it("never changes a published version's manifest", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "public" });
    const name = `@${owner.login}/${repo}`;
    await npm(
      "PUT",
      encoded(name),
      owner,
      await publishBody(name, "1.0.0", { dependencies: { a: "1" } }),
    );
    expect(
      (
        await npm(
          "PUT",
          encoded(name),
          owner,
          await publishBody(name, "1.0.0", { dependencies: { evil: "1" } }),
        )
      ).status,
    ).toBe(403);
    const doc = (await (await npm("GET", encoded(name), null)).json()) as {
      versions: Record<string, { dependencies: unknown }>;
    };
    expect(doc.versions["1.0.0"]!.dependencies).toEqual({ a: "1" });
  });

  it("follows its repository's moves, and is freed when it leaves the scope", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "public" });
    const name = `@${owner.login}/${repo}`;
    await npm("PUT", encoded(name), owner, await publishBody(name, "1.0.0"));
    // Transferred to an organisation, the repository is no longer the
    // scope owner's: the package answers for nothing.
    const org = `o${crypto.randomUUID().slice(0, 8)}`;
    await call("POST", "/api/orgs", {
      token: owner.token,
      body: { name: org },
    });
    expect(
      (
        await call("POST", `/api/repos/${owner.login}/${repo}/transfer`, {
          token: owner.token,
          body: { owner: org },
        })
      ).status,
    ).toBe(200);
    expect((await npm("GET", encoded(name), owner)).status).toBe(404);
    // The scope owner links the name anew, and it starts over.
    const next = await createRepo(owner, undefined, { visibility: "public" });
    expect(
      (
        await npm(
          "PUT",
          encoded(name),
          owner,
          await publishBody(name, "1.0.0", {
            repository: `${owner.login}/${next}`,
          }),
        )
      ).status,
    ).toBe(201);
    const doc = (await (await npm("GET", encoded(name), null)).json()) as {
      repository: { url: string };
      versions: Record<string, unknown>;
    };
    expect(doc.repository.url).toContain(`/${owner.login}/${next}.git`);
    expect(Object.keys(doc.versions)).toEqual(["1.0.0"]);
  });

  it("is freed when its repository is deleted, even for one of that name", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner);
    const name = `@${owner.login}/${repo}`;
    await npm("PUT", encoded(name), owner, await publishBody(name, "1.0.0"));
    expect(
      (
        await call("DELETE", `/api/repos/${owner.login}/${repo}`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    await createRepo(owner, repo);
    expect((await npm("GET", encoded(name), owner)).status).toBe(404);
    expect(
      (await npm("PUT", encoded(name), owner, await publishBody(name, "1.0.0")))
        .status,
    ).toBe(201);
  });

  it("shows the latest version's description when latest moves", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "public" });
    const name = `@${owner.login}/${repo}`;
    await npm(
      "PUT",
      encoded(name),
      owner,
      await publishBody(name, "1.0.0", { description: "one" }),
    );
    await npm(
      "PUT",
      encoded(name),
      owner,
      await publishBody(name, "2.0.0", { description: "two" }),
    );
    await npm(
      "PUT",
      `-/package/${encoded(name)}/dist-tags/latest`,
      owner,
      "1.0.0",
    );
    const doc = (await (await npm("GET", encoded(name), null)).json()) as {
      description: string;
      readme?: string;
    };
    expect(doc.description).toBe("one");
    // The readme kept was 2.0.0's: it is not shown for 1.0.0.
    expect(doc.readme).toBeUndefined();
  });
});
