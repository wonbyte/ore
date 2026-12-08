// Deploy keys: SSH keys that fetch, and with write push, one repository
// over the SSH gateway, acting for the admin who added them and confined
// to that repository.

import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { parseSshPublicKey } from "../src/auth/sshkey";
import { gatewayAuthorization } from "../src/ssh/gateway";
import {
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";

const SECRET = "test-ssh-gateway-secret-0123456789abcdef";
const ON = { ...env, SSH_GATEWAY: "on", SSH_GATEWAY_SECRET: SECRET } as Env;

async function freshKey(): Promise<{ line: string; digest: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const point = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const type = new TextEncoder().encode("ssh-ed25519");
  const blob = new Uint8Array(4 + type.length + 4 + point.length);
  const view = new DataView(blob.buffer);
  view.setUint32(0, type.length);
  blob.set(type, 4);
  view.setUint32(4 + type.length, point.length);
  blob.set(point, 8 + type.length);
  const line = `ssh-ed25519 ${btoa(String.fromCharCode(...blob))}`;
  const parsed = await parseSshPublicKey(line);
  if (!parsed.ok) throw new Error(parsed.reason);
  return { line, digest: parsed.key.digest };
}

// A request as the gateway sends it, to the Worker with the given env.
async function gateway(
  path: string,
  digest: string,
  options: {
    env?: Env;
    method?: string;
    secret?: string;
    signedPath?: string;
    now?: Date;
  } = {},
): Promise<Response> {
  const method = options.method ?? "GET";
  const authorization = await gatewayAuthorization(
    options.secret ?? SECRET,
    digest,
    method,
    options.signedPath ??
      new URL(path, BASE).pathname + new URL(path, BASE).search,
    options.now,
  );
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${BASE}${path}`, {
      method,
      headers: { authorization, "git-protocol": "version=2" },
    }),
    options.env ?? ON,
    ctx,
  );
  const bytes = await response.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return new Response(bytes, response);
}

const refs = (owner: string, repo: string, service: string) =>
  `/${owner}/${repo}.git/info/refs?service=${service}`;

async function addKey(
  user: TestUser,
  repo: string,
  body: Record<string, unknown>,
  owner = user.login,
): Promise<Response> {
  return call("POST", `/api/repos/${owner}/${repo}/keys`, {
    token: user.token,
    body,
  });
}

describe("deploy keys", () => {
  it("fetch their repository, and nothing else, with the access given", async () => {
    const admin = await createUser();
    const repo = await createRepo(admin, undefined, { visibility: "private" });
    const other = await createRepo(admin, undefined, { visibility: "public" });
    const read = await freshKey();
    const added = await addKey(admin, repo, {
      key: read.line,
      title: "deploy box",
    });
    expect(added.status).toBe(201);
    const view = (await added.json()) as { id: string; write: boolean };
    expect(view).toMatchObject({
      title: "deploy box",
      write: false,
      addedBy: admin.login,
      live: true,
    });

    // It fetches its repository, but does not push to it.
    expect(
      (await gateway(refs(admin.login, repo, "git-upload-pack"), read.digest))
        .status,
    ).toBe(200);
    expect(
      (await gateway(refs(admin.login, repo, "git-receive-pack"), read.digest))
        .status,
    ).toBe(403);
    // Another repository of the same admin is not there for it, even a
    // public one.
    expect(
      (await gateway(refs(admin.login, other, "git-upload-pack"), read.digest))
        .status,
    ).toBe(404);
    // It is greeted as a deploy key, and the API takes no gateway
    // credential.
    expect(
      await (await gateway("/api/ssh-gateway/whoami", read.digest)).json(),
    ).toEqual({ login: expect.stringMatching(/^deploy-key:SHA256:\S+$/) });
    expect((await gateway("/api/user", read.digest)).status).toBe(401);

    // A key that writes pushes.
    const write = await freshKey();
    expect(
      (await addKey(admin, repo, { key: write.line, write: true })).status,
    ).toBe(201);
    expect(
      (await gateway(refs(admin.login, repo, "git-receive-pack"), write.digest))
        .status,
    ).toBe(200);

    // Listed for admins; deleted, it lets no one in.
    const listed = (await (
      await call("GET", `/api/repos/${admin.login}/${repo}/keys`, {
        token: admin.token,
      })
    ).json()) as { keys: { id: string; write: boolean }[] };
    expect(listed.keys.map((key) => key.write)).toEqual([false, true]);
    expect(
      (
        await call(
          "DELETE",
          `/api/repos/${admin.login}/${repo}/keys/${view.id}`,
          {
            token: admin.token,
          },
        )
      ).status,
    ).toBe(204);
    expect(
      (await gateway(refs(admin.login, repo, "git-upload-pack"), read.digest))
        .status,
    ).toBe(401);
  });

  it("are held once: by a user or by one repository", async () => {
    const admin = await createUser();
    const repo = await createRepo(admin);
    const second = await createRepo(admin);
    const key = await freshKey();
    expect((await addKey(admin, repo, { key: key.line })).status).toBe(201);
    expect((await addKey(admin, repo, { key: key.line })).status).toBe(409);
    expect((await addKey(admin, second, { key: key.line })).status).toBe(409);
    expect(
      (
        await call("POST", "/api/user/keys", {
          token: admin.token,
          body: { key: key.line },
        })
      ).status,
    ).toBe(409);
    // And a user's key is no deploy key.
    const own = await freshKey();
    expect(
      (
        await call("POST", "/api/user/keys", {
          token: admin.token,
          body: { key: own.line },
        })
      ).status,
    ).toBe(201);
    expect((await addKey(admin, second, { key: own.line })).status).toBe(409);
  });

  it("are for admins, and stop with their adder's tokens", async () => {
    const admin = await createUser();
    const writer = await createUser();
    const repo = await createRepo(admin, undefined, { visibility: "private" });
    await call(
      "PUT",
      `/api/repos/${admin.login}/${repo}/collaborators/${writer.login}`,
      { token: admin.token, body: { role: "write" } },
    );
    const key = await freshKey();
    expect(
      (await addKey(writer, repo, { key: key.line }, admin.login)).status,
    ).toBe(403);
    expect(
      (
        await call("GET", `/api/repos/${admin.login}/${repo}/keys`, {
          token: writer.token,
        })
      ).status,
    ).toBe(403);
    expect(
      (await addKey(admin, repo, { key: key.line, write: "yes" })).status,
    ).toBe(422);
    expect((await addKey(admin, repo, { key: key.line })).status).toBe(201);
    expect(
      (await gateway(refs(admin.login, repo, "git-upload-pack"), key.digest))
        .status,
    ).toBe(200);
    const revoked = await call("POST", `/admin/users/${admin.login}/tokens`, {
      admin: true,
      body: { revokeExisting: true },
    });
    expect(revoked.status).toBe(201);
    const { token } = (await revoked.json()) as { token: string };
    expect(
      (await gateway(refs(admin.login, repo, "git-upload-pack"), key.digest))
        .status,
    ).toBe(401);
    const listed = (await (
      await call("GET", `/api/repos/${admin.login}/${repo}/keys`, { token })
    ).json()) as { keys: { live: boolean }[] };
    expect(listed.keys).toEqual([expect.objectContaining({ live: false })]);
  });

  it("stop when their adder loses access", async () => {
    const owner = await createUser();
    const admin = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "private" });
    const grant = (role: string) =>
      call(
        "PUT",
        `/api/repos/${owner.login}/${repo}/collaborators/${admin.login}`,
        { token: owner.token, body: { role } },
      );
    await grant("admin");
    const key = await freshKey();
    expect(
      (await addKey(admin, repo, { key: key.line, write: true }, owner.login))
        .status,
    ).toBe(201);
    expect(
      (await gateway(refs(owner.login, repo, "git-receive-pack"), key.digest))
        .status,
    ).toBe(200);
    // Down to read, a key that writes only reads: never more than its
    // adder has.
    await grant("read");
    expect(
      (await gateway(refs(owner.login, repo, "git-receive-pack"), key.digest))
        .status,
    ).toBe(403);
    expect(
      (await gateway(refs(owner.login, repo, "git-upload-pack"), key.digest))
        .status,
    ).toBe(200);
    // Removed, it lets no one in, and the list says so.
    await call(
      "DELETE",
      `/api/repos/${owner.login}/${repo}/collaborators/${admin.login}`,
      { token: owner.token },
    );
    expect(
      (await gateway(refs(owner.login, repo, "git-upload-pack"), key.digest))
        .status,
    ).toBe(404);
    const listed = (await (
      await call("GET", `/api/repos/${owner.login}/${repo}/keys`, {
        token: owner.token,
      })
    ).json()) as { keys: { live: boolean }[] };
    expect(listed.keys).toEqual([expect.objectContaining({ live: false })]);
  });

  it("are added and deleted from the settings page", async () => {
    const admin = await createUser();
    const repo = await createRepo(admin, undefined, { visibility: "private" });
    const login = await call("POST", "/login", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BASE,
      },
      rawBody: new URLSearchParams({ token: admin.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const form = (path: string, fields: Record<string, string>) =>
      call("POST", path, {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: BASE,
          cookie,
        },
        rawBody: new URLSearchParams({ csrf, ...fields }).toString(),
      });
    const key = await freshKey();
    const added = await form(`/${admin.login}/${repo}/keys`, {
      title: "web server",
      key: key.line,
      write: "on",
    });
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toContain("done=deploy-keys");
    const settings = await (
      await call("GET", `/${admin.login}/${repo}/settings`, {
        headers: { cookie },
      })
    ).text();
    expect(settings).toContain("Deploy keys");
    expect(settings).toContain("web server");
    expect(settings).toContain("read and write");
    // The same key again names what is wrong.
    const again = await form(`/${admin.login}/${repo}/keys`, {
      key: key.line,
    });
    expect(again.headers.get("location")).toContain("error=deploy-key-taken");
    const { keys } = (await (
      await call("GET", `/api/repos/${admin.login}/${repo}/keys`, {
        token: admin.token,
      })
    ).json()) as { keys: { id: string }[] };
    const deleted = await form(
      `/${admin.login}/${repo}/keys/${keys[0]!.id}/delete`,
      {},
    );
    expect(deleted.headers.get("location")).toContain("done=deploy-keys");
    expect(
      (await gateway(refs(admin.login, repo, "git-upload-pack"), key.digest))
        .status,
    ).toBe(401);
  });
});
