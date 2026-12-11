// The container registry: blob uploads in one go or in chunks (across a
// multipart part boundary), digests checked, manifests and tags pushed and
// pulled, image indexes, deletes, and the repository's access throughout.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { MAX_OCI_REPO_BYTES, OCI_PART_BYTES } from "../src/oci/registry";
import {
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";

async function digestOf(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function auth(user: TestUser | null): Record<string, string> {
  return user === null ? {} : { authorization: basic(user.token) };
}

function v2(
  method: string,
  path: string,
  user: TestUser | null,
  body?: BodyInit,
  headers: Record<string, string> = {},
) {
  return call(method, `/v2/${path}`, {
    headers: { ...auth(user), ...headers },
    ...(body !== undefined ? { rawBody: body } : {}),
  });
}

// Pushes a blob in one request, as `docker push` does for a small one.
async function pushBlob(
  user: TestUser,
  name: string,
  bytes: Uint8Array,
): Promise<string> {
  const digest = await digestOf(bytes);
  const response = await v2(
    "POST",
    `${name}/blobs/uploads/?digest=${digest}`,
    user,
    bytes,
  );
  expect(response.status).toBe(201);
  return digest;
}

async function imageManifest(
  user: TestUser,
  name: string,
  layer = "layer bytes",
) {
  const config = await pushBlob(user, name, new TextEncoder().encode("{}"));
  const layerBytes = new TextEncoder().encode(layer);
  const layerDigest = await pushBlob(user, name, layerBytes);
  return JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: {
      mediaType: "application/vnd.oci.image.config.v1+json",
      digest: config,
      size: 2,
    },
    layers: [
      {
        mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
        digest: layerDigest,
        size: layerBytes.length,
      },
    ],
  });
}

const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

describe("container registry", () => {
  it("counts stored bytes and refuses uploads past the repository's limit", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner);
    const name = `${owner.login}/${repo}`;
    const record = (await catalog.getRepo(owner.login, repo))!;
    const object = env.REPO_OBJECT.getByName(record.artifactsName);
    const used = () => object.storageUsed("oci", record.generation);
    const errorCode = async (response: Response) =>
      ((await response.json()) as { errors: { code: string }[] }).errors[0]!
        .code;

    const manifest = await imageManifest(owner, name);
    // The config ("{}") and the layer, each counted once.
    expect(await used()).toBe(2 + "layer bytes".length);
    await pushBlob(owner, name, new TextEncoder().encode("{}"));
    expect(await used()).toBe(2 + "layer bytes".length);
    expect(
      (
        await v2("PUT", `${name}/manifests/v1`, owner, manifest, {
          "content-type": OCI_MANIFEST,
        })
      ).status,
    ).toBe(201);
    expect(await used()).toBe(2 + "layer bytes".length + manifest.length);

    // An upload started while there was room.
    const started = await v2("POST", `${name}/blobs/uploads/`, owner);
    const location = started.headers.get("location")!;
    const late = new TextEncoder().encode("late blob!");
    expect(
      (await call("PATCH", location, { headers: auth(owner), rawBody: late }))
        .status,
    ).toBe(202);

    // Fill the repository to within a few bytes of its limit.
    expect(
      await object.reserveStorage(
        "oci",
        record.generation,
        MAX_OCI_REPO_BYTES - (await used()) - 4,
        MAX_OCI_REPO_BYTES,
      ),
    ).toBe(true);
    const blob = new TextEncoder().encode("ten bytes!");
    const digest = await digestOf(blob);
    const whole = await v2(
      "POST",
      `${name}/blobs/uploads/?digest=${digest}`,
      owner,
      blob,
    );
    expect(whole.status).toBe(403);
    expect(await errorCode(whole)).toBe("DENIED");
    expect((await v2("HEAD", `${name}/blobs/${digest}`, owner)).status).toBe(
      404,
    );
    // Nor in chunks: the bytes are cut off as they arrive.
    const chunked = await v2("POST", `${name}/blobs/uploads/`, owner);
    const refused = await call("PATCH", chunked.headers.get("location")!, {
      headers: auth(owner),
      rawBody: blob,
    });
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe("DENIED");
    // The upload started earlier cannot end in a blob either.
    const ended = await call(
      "PUT",
      `${location}?digest=${await digestOf(late)}`,
      { headers: auth(owner) },
    );
    expect(ended.status).toBe(403);
    expect(await errorCode(ended)).toBe("DENIED");
    // A blob already stored is still mounted, and pulls.
    const config = JSON.parse(manifest).config.digest as string;
    expect(
      (await v2("POST", `${name}/blobs/uploads/?mount=${config}`, owner))
        .status,
    ).toBe(201);
    expect((await v2("GET", `${name}/manifests/v1`, owner)).status).toBe(200);
  });

  it("answers /v2/ only for working credentials", async () => {
    const user = await createUser();
    const anonymous = await v2("GET", "", null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe('Basic realm="ore"');
    const signed = await call("GET", "/v2/", { headers: auth(user) });
    expect(signed.status).toBe(200);
    expect(signed.headers.get("docker-distribution-api-version")).toBe(
      "registry/2.0",
    );
    // Uppercase is not a registry name, nor is one too long.
    const upper = await v2("GET", "Alice/Repo/tags/list", user);
    expect(upper.status).toBe(404);
    expect(
      ((await upper.json()) as { errors: { code: string }[] }).errors[0]!.code,
    ).toBe("NAME_INVALID");
    const long = await v2(
      "GET",
      `${user.login}/r/${"a".repeat(129)}/tags/list`,
      user,
    );
    expect(
      ((await long.json()) as { errors: { code: string }[] }).errors[0]!.code,
    ).toBe("NAME_INVALID");
    // A /v2/ path that is no registry endpoint is not the registry's.
    const other = await v2("GET", "anything", user);
    expect(other.headers.get("docker-distribution-api-version")).toBeNull();
  });

  it("pushes and pulls an image", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "public" });
    const name = `${owner.login}/${repo}`;
    const manifest = await imageManifest(owner, name);
    const pushed = await v2("PUT", `${name}/manifests/v1`, owner, manifest, {
      "content-type": OCI_MANIFEST,
    });
    expect(pushed.status).toBe(201);
    const digest = pushed.headers.get("docker-content-digest")!;
    expect(digest).toBe(await digestOf(new TextEncoder().encode(manifest)));

    // Anyone pulls a public repository's image, by tag or digest.
    for (const reference of ["v1", digest]) {
      const pulled = await v2("GET", `${name}/manifests/${reference}`, null);
      expect(pulled.status).toBe(200);
      expect(pulled.headers.get("content-type")).toBe(OCI_MANIFEST);
      expect(await pulled.text()).toBe(manifest);
    }
    const head = await v2("HEAD", `${name}/manifests/v1`, null);
    expect(head.headers.get("docker-content-digest")).toBe(digest);
    const layer = JSON.parse(manifest).layers[0].digest as string;
    const blob = await v2("GET", `${name}/blobs/${layer}`, null);
    expect(await blob.text()).toBe("layer bytes");
    expect(
      (await v2("HEAD", `${name}/blobs/sha256:${"0".repeat(64)}`, null)).status,
    ).toBe(404);

    // A second image below the repository, sharing its blobs: a mount
    // of a blob it has needs no upload.
    const mounted = await v2(
      "POST",
      `${name}/api/blobs/uploads/?mount=${layer}&from=${name}`,
      owner,
    );
    expect(mounted.status).toBe(201);
    expect(
      (
        await v2("PUT", `${name}/api/manifests/latest`, owner, manifest, {
          "content-type": OCI_MANIFEST,
        })
      ).status,
    ).toBe(201);

    // Tags, paged.
    await v2("PUT", `${name}/manifests/v2`, owner, manifest, {
      "content-type": OCI_MANIFEST,
    });
    const list = await v2("GET", `${name}/tags/list?n=1`, null);
    expect(await list.json()).toEqual({ name, tags: ["v1"] });
    expect(list.headers.get("link")).toContain("last=v1");

    // An index of the image's manifests.
    const index = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [{ mediaType: OCI_MANIFEST, digest, size: manifest.length }],
    });
    expect(
      (
        await v2("PUT", `${name}/manifests/multi`, owner, index, {
          "content-type": "application/vnd.oci.image.index.v1+json",
        })
      ).status,
    ).toBe(201);

    // The repository's packages list it.
    const packages = (await (
      await call("GET", `/api/repos/${name}/packages`)
    ).json()) as {
      containers: { name: string; tags: { tag: string }[] }[];
    };
    expect(packages.containers.map((image) => image.name)).toEqual([
      name,
      `${name}/api`,
    ]);

    const page = await (await call("GET", `/${name}/packages`)).text();
    // "latest" is the pull command's tag whenever there is one.
    expect(page).toContain(`docker pull ore.test/${name}/api:latest`);
    expect(page).toContain(`docker pull ore.test/${name}:`);
    expect(page).toContain(`${name}/api`);

    // Deleting a tag keeps the manifest; deleting the manifest takes its
    // tags.
    expect((await v2("DELETE", `${name}/manifests/v2`, owner)).status).toBe(
      202,
    );
    expect((await v2("GET", `${name}/manifests/v2`, null)).status).toBe(404);
    expect((await v2("GET", `${name}/manifests/${digest}`, null)).status).toBe(
      200,
    );
    expect(
      (await v2("DELETE", `${name}/manifests/${digest}`, owner)).status,
    ).toBe(202);
    expect((await v2("GET", `${name}/manifests/v1`, null)).status).toBe(404);
  });

  it("takes a blob in chunks, across parts, and checks its digest", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner);
    const name = `${owner.login}/${repo}`;
    // A part and a bit, sent as three uneven chunks.
    const bytes = new Uint8Array(OCI_PART_BYTES + 1000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) % 251;
    const digest = await digestOf(bytes);
    const started = await v2("POST", `${name}/blobs/uploads/`, owner);
    expect(started.status).toBe(202);
    let location = started.headers.get("location")!;
    const cuts = [0, 3_000_000, OCI_PART_BYTES + 10, bytes.length];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const chunk = bytes.slice(cuts[i], cuts[i + 1]);
      const sent = await call("PATCH", location, {
        headers: {
          ...auth(owner),
          "content-range": `${cuts[i]}-${cuts[i + 1]! - 1}`,
        },
        rawBody: chunk,
      });
      expect(sent.status).toBe(202);
      expect(sent.headers.get("range")).toBe(`0-${cuts[i + 1]! - 1}`);
      location = sent.headers.get("location")!;
    }
    // One chunk at a time: an upload another request holds is busy.
    const busy = await v2("POST", `${name}/blobs/uploads/`, owner);
    const busyAt = busy.headers.get("location")!;
    // The first request holds the upload while it reads its body: once
    // the handler asks for a second chunk (it has the first, so it holds
    // the upload), the second request is sent, and the first finishes
    // after it. No chunk is pulled before it is asked for.
    let reading!: () => void;
    const holding = new Promise<void>((resolve) => (reading = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let sent = 0;
    const first = call("PATCH", busyAt, {
      headers: auth(owner),
      rawBody: new ReadableStream(
        {
          async pull(controller) {
            sent++;
            if (sent === 1) controller.enqueue(new Uint8Array(10));
            else if (sent === 2) {
              reading();
              await released;
              controller.enqueue(new Uint8Array(10));
            } else controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    });
    await holding;
    const second = await call("PATCH", busyAt, {
      headers: auth(owner),
      rawBody: new Uint8Array(5),
    });
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(202);
    const after = await call("GET", busyAt, { headers: auth(owner) });
    expect(after.headers.get("range")).toBe("0-19");
    // A chunk out of place is refused.
    const misplaced = await call("PATCH", location, {
      headers: { ...auth(owner), "content-range": "5-9" },
      rawBody: new Uint8Array(5),
    });
    expect(misplaced.status).toBe(416);
    const finished = await call("PUT", `${location}?digest=${digest}`, {
      headers: auth(owner),
    });
    expect(finished.status).toBe(201);
    const blob = await v2("GET", `${name}/blobs/${digest}`, owner);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    // The upload is over.
    expect((await call("GET", location, { headers: auth(owner) })).status).toBe(
      404,
    );

    // A digest that does not match stores nothing, small or large.
    const wrong = `sha256:${"1".repeat(64)}`;
    const small = await v2(
      "POST",
      `${name}/blobs/uploads/?digest=${wrong}`,
      owner,
      new Uint8Array([1, 2, 3]),
    );
    expect(small.status).toBe(400);
    expect(
      ((await small.json()) as { errors: { code: string }[] }).errors[0]!.code,
    ).toBe("DIGEST_INVALID");
    const large = await v2(
      "POST",
      `${name}/blobs/uploads/?digest=${wrong}`,
      owner,
      bytes,
    );
    expect(large.status).toBe(400);
    expect((await v2("HEAD", `${name}/blobs/${wrong}`, owner)).status).toBe(
      404,
    );

    // A manifest naming a blob not pushed is refused.
    const orphan = JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      config: { digest: wrong, size: 1 },
      layers: [],
    });
    const refused = await v2("PUT", `${name}/manifests/x`, owner, orphan, {
      "content-type": OCI_MANIFEST,
    });
    expect(refused.status).toBe(400);
    expect(
      ((await refused.json()) as { errors: { code: string }[] }).errors[0]!
        .code,
    ).toBe("MANIFEST_BLOB_UNKNOWN");
  });

  it("takes its repository's access", async () => {
    const owner = await createUser();
    const reader = await createUser();
    const stranger = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "private" });
    const name = `${owner.login}/${repo}`;
    await call("PUT", `/api/repos/${name}/collaborators/${reader.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    const manifest = await imageManifest(owner, name);
    await v2("PUT", `${name}/manifests/v1`, owner, manifest, {
      "content-type": OCI_MANIFEST,
    });
    expect((await v2("GET", `${name}/manifests/v1`, reader)).status).toBe(200);
    // Not readable: as if it were not there; anonymous is challenged.
    const hidden = await v2("GET", `${name}/manifests/v1`, stranger);
    expect(hidden.status).toBe(404);
    expect(
      ((await hidden.json()) as { errors: { code: string }[] }).errors[0]!.code,
    ).toBe("NAME_UNKNOWN");
    expect((await v2("GET", `${name}/manifests/v1`, null)).status).toBe(401);
    // Readers do not push.
    const denied = await v2("POST", `${name}/blobs/uploads/`, reader);
    expect(denied.status).toBe(403);
    expect(
      ((await denied.json()) as { errors: { code: string }[] }).errors[0]!.code,
    ).toBe("DENIED");
    expect((await v2("DELETE", `${name}/manifests/v1`, reader)).status).toBe(
      403,
    );
  });
});
