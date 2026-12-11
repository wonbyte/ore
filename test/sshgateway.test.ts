// The SSH gateway's side of ore: signed requests on behalf of a key, the
// whoami lookup, git over smart HTTP as the key's owner, and everything
// staying shut while the flag is off. The SSH server itself (ssh/) has
// its own Go tests, and scripts/e2e.sh drives real git through both.

import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { parseSshPublicKey } from "../src/auth/sshkey";
import {
  ADMIT_TTL_MS,
  Admissions,
  perSourceLimit,
  sourceOf,
  sourceTag,
  gatewayName,
  gatewayPool,
  handleConnect,
  retryUntilReady,
} from "../src/ssh/container";
import { gatewayAuthorization, sshGatewayConfig } from "../src/ssh/gateway";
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

async function userWithKey(): Promise<TestUser & { digest: string }> {
  const user = await createUser();
  const key = await freshKey();
  const added = await call("POST", "/api/user/keys", {
    token: user.token,
    body: { key: key.line },
  });
  expect(added.status).toBe(201);
  return { ...user, digest: key.digest };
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

describe("SSH gateway", () => {
  it("signs as the Go server does", async () => {
    // The same vector is checked in ssh/gateway_test.go.
    expect(
      await gatewayAuthorization(
        "s".repeat(32),
        "ab".repeat(32),
        "get",
        "/api/ssh-gateway/whoami",
        new Date(1_700_000_000_000),
      ),
    ).toBe(
      `OreSSH ${"ab".repeat(32)}.1700000000.2120a8aa105dfd3c1fd69bb7a8b58d0064a02485d5637e2d57f971a6716f3f61`,
    );
  });

  it("names a key's owner for a signed request", async () => {
    const user = await userWithKey();
    const response = await gateway("/api/ssh-gateway/whoami", user.digest);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ login: user.login });
  });

  it("refuses unknown keys, bad signatures and stale ones", async () => {
    const user = await userWithKey();
    const unknown = await freshKey();
    expect(
      (await gateway("/api/ssh-gateway/whoami", unknown.digest)).status,
    ).toBe(401);
    expect(
      (
        await gateway("/api/ssh-gateway/whoami", user.digest, {
          secret: "x".repeat(40),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await gateway("/api/ssh-gateway/whoami", user.digest, {
          now: new Date(Date.now() - 10 * 60_000),
        })
      ).status,
    ).toBe(401);
    // A signature names its path: one for whoami opens nothing else.
    const repo = await createRepo(user, undefined, { visibility: "private" });
    expect(
      (
        await gateway(
          `/${user.login}/${repo}.git/info/refs?service=git-upload-pack`,
          user.digest,
          { signedPath: "/api/ssh-gateway/whoami" },
        )
      ).status,
    ).toBe(401);
    // A malformed credential is refused, not read as anonymous.
    const ctx = createExecutionContext();
    const malformed = await worker.fetch(
      new Request(`${BASE}/api/ssh-gateway/whoami`, {
        headers: { authorization: "OreSSH nonsense" },
      }),
      ON,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(malformed.status).toBe(401);
  });

  it("serves git as the key's owner, and only what they may read", async () => {
    const user = await userWithKey();
    const repo = await createRepo(user, undefined, { visibility: "private" });
    const own = await gateway(
      `/${user.login}/${repo}.git/info/refs?service=git-upload-pack`,
      user.digest,
    );
    expect(own.status).toBe(200);
    expect(new TextDecoder().decode(await own.arrayBuffer())).toContain(
      "version 2",
    );
    const other = await userWithKey();
    expect(
      (
        await gateway(
          `/${user.login}/${repo}.git/info/refs?service=git-upload-pack`,
          other.digest,
        )
      ).status,
    ).toBe(404);
  });

  it("signs the query: a fetch's signature does not open a push", async () => {
    const user = await userWithKey();
    const repo = await createRepo(user, undefined, { visibility: "private" });
    const base = `/${user.login}/${repo}.git/info/refs`;
    expect(
      (
        await gateway(`${base}?service=git-receive-pack`, user.digest, {
          signedPath: `${base}?service=git-upload-pack`,
        })
      ).status,
    ).toBe(401);
  });

  it("acts with write scope, not admin", async () => {
    const user = await userWithKey();
    const repo = await createRepo(user, undefined, { visibility: "private" });
    // An empty receive-pack probe needs write, which a key has.
    const probe = await gateway(
      `/${user.login}/${repo}.git/info/refs?service=git-receive-pack`,
      user.digest,
    );
    expect(probe.status).toBe(200);
    // The API does not take a gateway credential at all.
    expect((await gateway("/api/user", user.digest)).status).toBe(401);
  });

  it("stops serving a key once its owner revokes everything", async () => {
    const user = await userWithKey();
    expect((await gateway("/api/ssh-gateway/whoami", user.digest)).status).toBe(
      200,
    );
    const revoked = await call("POST", `/admin/users/${user.login}/tokens`, {
      admin: true,
      body: { revokeExisting: true },
    });
    expect(revoked.status).toBe(201);
    expect((await gateway("/api/ssh-gateway/whoami", user.digest)).status).toBe(
      401,
    );
  });

  it("stays shut while the flag is off", async () => {
    const user = await userWithKey();
    const repo = await createRepo(user);
    for (const off of [
      env,
      { ...env, SSH_GATEWAY_SECRET: SECRET } as Env,
      { ...env, SSH_GATEWAY: "on" } as Env,
      { ...env, SSH_GATEWAY: "on", SSH_GATEWAY_SECRET: "short" } as Env,
      {
        ...env,
        SSH_GATEWAY: "yes",
        SSH_GATEWAY_SECRET: SECRET,
      } as unknown as Env,
    ]) {
      expect(sshGatewayConfig(off)).toBeNull();
      expect(
        (await gateway("/api/ssh-gateway/whoami", user.digest, { env: off }))
          .status,
      ).toBe(401);
      expect(
        (
          await gateway(
            `/${user.login}/${repo}.git/info/refs?service=git-upload-pack`,
            user.digest,
            { env: off },
          )
        ).status,
      ).toBe(401);
    }
    expect(sshGatewayConfig(ON)).toEqual({ secret: SECRET });
  });

  it("closes TCP connections while off or without a container", async () => {
    for (const config of [env, ON]) {
      let closed = false;
      const socket = {
        close: async () => {
          closed = true;
        },
      } as unknown as Socket;
      await handleConnect(socket, config);
      expect(closed).toBe(true);
    }
  });
});

describe("the gateway pool", () => {
  it("reads its size and limit from the vars, within bounds", () => {
    const pool = (vars: object) => gatewayPool({ ...env, ...vars } as Env);
    expect(pool({})).toEqual({ instances: 1, connections: 40 });
    expect(
      pool({ SSH_GATEWAY_INSTANCES: "4", SSH_GATEWAY_CONNECTIONS: "25" }),
    ).toEqual({ instances: 4, connections: 25 });
    expect(
      pool({ SSH_GATEWAY_INSTANCES: "99", SSH_GATEWAY_CONNECTIONS: "0" }),
    ).toEqual({ instances: 8, connections: 40 });
    expect(pool({ SSH_GATEWAY_INSTANCES: "two" }).instances).toBe(1);
    expect([0, 1, 3].map(gatewayName)).toEqual(["ssh", "ssh-1", "ssh-3"]);
  });

  it("admits up to the limit, and lapses admissions that never connect", () => {
    const room = new Admissions();
    expect(room.idle(0)).toBe(true);
    expect(room.admit(0, 2)).toBe(true);
    expect(room.admit(0, 2)).toBe(true);
    expect(room.admit(0, 2)).toBe(false);
    room.opened();
    expect(room.open).toBe(1);
    expect(room.idle(0)).toBe(false);
    // The second admission never connected: its room comes back.
    expect(room.admit(ADMIT_TTL_MS + 1, 2)).toBe(true);
    room.closed();
    expect(room.idle(ADMIT_TTL_MS * 3)).toBe(true);
    room.closed();
    expect(room.open).toBe(0);
  });

  it("tags a connection's source without logging its address", async () => {
    const day = "2026-12-11";
    const a = await sourceTag("pepper", "203.0.113.5", day);
    expect(a).toMatch(/^v4:[0-9a-f]{12}$/);
    expect(a).not.toContain("203.0.113");
    expect(await sourceTag("pepper", "203.0.113.5", day)).toBe(a);
    expect(await sourceTag("pepper", "198.51.100.7", day)).not.toBe(a);
    expect(await sourceTag("pepper", "203.0.113.5", "2026-12-12")).not.toBe(a);
    expect(await sourceTag("pepper", "2001:db8:0::/48", day)).toMatch(
      /^v6:[0-9a-f]{12}$/,
    );
    expect(await sourceTag("pepper", "", day)).toBe("none");
  });

  it("holds one client address to its share of a gateway", () => {
    const room = new Admissions();
    const share = perSourceLimit(40);
    expect(share).toBe(4);
    for (let i = 0; i < share; i++)
      expect(room.admit(0, 40, "203.0.113.5", share)).toBe(true);
    expect(room.admit(0, 40, "203.0.113.5", share)).toBe(false);
    // Another address still gets in, and an unknown one is not held back.
    expect(room.admit(0, 40, "198.51.100.7", share)).toBe(true);
    expect(room.admit(0, 40, "", share)).toBe(true);
    // Open connections count until they close.
    const source = room.opened();
    expect(source).toBe("");
    const room2 = new Admissions();
    expect(room2.admit(0, 40, "203.0.113.5", 1)).toBe(true);
    expect(room2.opened()).toBe("203.0.113.5");
    expect(room2.admit(0, 40, "203.0.113.5", 1)).toBe(false);
    room2.closed("203.0.113.5");
    expect(room2.admit(0, 40, "203.0.113.5", 1)).toBe(true);
    expect(perSourceLimit(5)).toBe(2);
    expect(sourceOf("203.0.113.5:51234")).toBe("203.0.113.5");
    expect(sourceOf("[2001:db8::1]:51234")).toBe("2001:db8:0::/48");
    // Addresses of one /48 count as one source: a network that holds many
    // /64s (or /56s) cannot take a share for each.
    expect(sourceOf("[2001:db8:0:0:abcd::9]:1")).toBe("2001:db8:0::/48");
    expect(sourceOf("[2001:db8:0:1::9]:1")).toBe("2001:db8:0::/48");
    expect(sourceOf("[2001:db8:0:ff00::9]:1")).toBe("2001:db8:0::/48");
    expect(sourceOf("[2001:db8:1::9]:1")).toBe("2001:db8:1::/48");
    expect(sourceOf("[::ffff:203.0.113.5]:22")).toBe("203.0.113.5");
    expect(sourceOf(undefined)).toBe("");
  });

  it("lapses an admission on time even when later ones arrive", () => {
    const room = new Admissions();
    // One admission never connects; a later one does.
    expect(room.admit(0, 2)).toBe(true);
    expect(room.admit(ADMIT_TTL_MS - 1, 2)).toBe(true);
    room.opened();
    // The stale one is gone 30 s after it was taken, not 30 s after the
    // arrival: room for one more.
    expect(room.admit(ADMIT_TTL_MS + 1, 2)).toBe(true);
    expect(room.admit(ADMIT_TTL_MS + 1, 2)).toBe(false);
    // Room given back after a failed admit.
    room.release();
    expect(room.admit(ADMIT_TTL_MS + 1, 2)).toBe(true);
  });

  it("sends a connection to the first gateway with room, and closes it when all are full", async () => {
    const asked: string[] = [];
    const connected: string[] = [];
    const full = new Set(["ssh"]);
    const binding = {
      getByName: (name: string) => ({
        admit: async (limit: number, first: boolean) => {
          asked.push(`${name}:${limit}:${first}`);
          return !full.has(name);
        },
        connect: () => {
          connected.push(name);
          return {
            readable: new ReadableStream({ start: (c) => c.close() }),
            writable: new WritableStream(),
            close: async () => {},
          };
        },
      }),
    };
    const pooled = {
      ...ON,
      SSH_GATEWAY_CONTAINER: binding,
      SSH_GATEWAY_INSTANCES: "3",
      SSH_GATEWAY_CONNECTIONS: "10",
    } as unknown as Env;
    const socket = () => {
      let closed = false;
      return {
        readable: new ReadableStream({ start: (c) => c.close() }),
        writable: new WritableStream(),
        close: async () => {
          closed = true;
        },
        get wasClosed() {
          return closed;
        },
      };
    };
    await handleConnect(socket() as unknown as Socket, pooled);
    expect(asked).toEqual(["ssh:10:true", "ssh-1:10:false"]);
    expect(connected).toEqual(["ssh-1"]);

    full.add("ssh-1").add("ssh-2");
    asked.length = 0;
    const last = socket();
    await handleConnect(last as unknown as Socket, pooled);
    expect(asked).toEqual(["ssh:10:true", "ssh-1:10:false", "ssh-2:10:false"]);
    expect(connected).toEqual(["ssh-1"]);
    expect(last.wasClosed).toBe(true);
  });
});

describe("waiting for the gateway's container", () => {
  // A clock that moves only when slept on, so no test waits for real.
  function fakeClock() {
    let now = 0;
    return {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
    };
  }

  it("retries until no container instance turns into one", async () => {
    let tries = 0;
    const errors: unknown[] = [];
    const value = await retryUntilReady(
      async () => {
        tries += 1;
        if (tries < 4)
          throw new Error(
            "There is no container instance that can be provided to this Durable Object, try again later",
          );
        return "socket";
      },
      (error) => errors.push(error),
      { clock: fakeClock(), deadlineMs: 60_000, retryMs: 2_000 },
    );
    expect(value).toBe("socket");
    expect(tries).toBe(4);
    expect(errors).toEqual([]);
  });

  it("gives up at the deadline and reports the last error once", async () => {
    let tries = 0;
    const errors: unknown[] = [];
    const clock = fakeClock();
    const value = await retryUntilReady(
      async () => {
        tries += 1;
        throw new Error(`no instance ${tries}`);
      },
      (error) => errors.push(error),
      { clock, deadlineMs: 10_000, retryMs: 2_000 },
    );
    expect(value).toBeNull();
    expect(tries).toBe(6);
    expect(clock.now()).toBeLessThanOrEqual(10_000);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("no instance 6");
  });

  it("also retries a container that never listens, and says so", async () => {
    const errors: unknown[] = [];
    const value = await retryUntilReady(
      async () => null,
      (error) => errors.push(error),
      { clock: fakeClock(), deadlineMs: 4_000, retryMs: 2_000 },
    );
    expect(value).toBeNull();
    expect((errors[0] as Error).message).toBe(
      "container did not start listening",
    );
  });

  it("reports an earlier failure though a later try only finds nothing", async () => {
    let tries = 0;
    const errors: unknown[] = [];
    await retryUntilReady(
      async () => {
        tries += 1;
        if (tries === 1) throw new Error("start failed");
        return null;
      },
      (error) => errors.push(error),
      { clock: fakeClock(), deadlineMs: 6_000, retryMs: 2_000 },
    );
    expect((errors[0] as Error).message).toBe("start failed");
  });

  it("hands each try the deadline", async () => {
    const seen: number[] = [];
    const clock = fakeClock();
    await retryUntilReady(
      async (deadline) => {
        seen.push(deadline);
        return null;
      },
      () => {},
      { clock, deadlineMs: 4_000, retryMs: 2_000 },
    );
    expect(new Set(seen)).toEqual(new Set([4_000]));
  });

  it("stops once the client has gone, without reporting", async () => {
    let tries = 0;
    let gone = false;
    const errors: unknown[] = [];
    const value = await retryUntilReady(
      async () => {
        tries += 1;
        gone = true;
        throw new Error("no instance");
      },
      (error) => errors.push(error),
      { clock: fakeClock(), abandoned: () => gone },
    );
    expect(value).toBeNull();
    expect(tries).toBe(1);
    expect(errors).toEqual([]);
  });
});

describe("the SSH clone address", () => {
  async function repoAs(user: TestUser, name: string, withEnv: Env) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`${BASE}/api/repos/${user.login}/${name}`, {
        headers: { authorization: `Bearer ${user.token}` },
      }),
      withEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    return (await response.json()) as { cloneUrl: string; sshUrl?: string };
  }

  it("is given only while the gateway can answer and SSH_HOST is set", async () => {
    const user = await createUser();
    const name = await createRepo(user);
    const host = { SSH_HOST: "ssh.ore.test" };
    // A stand-in binding: only its presence is read.
    const bound = { SSH_GATEWAY_CONTAINER: {} };
    const url = async (extra: object) =>
      (await repoAs(user, name, { ...env, ...extra } as Env)).sshUrl;
    expect(await url({ ...ON, ...host, ...bound })).toBe(
      `ssh://git@ssh.ore.test/${user.login}/${name}.git`,
    );
    expect(await url({ ...ON, ...bound })).toBeUndefined();
    // No container: every connection would be closed, so no address.
    expect(await url({ ...ON, ...host })).toBeUndefined();
    expect(await url({ ...host, ...bound })).toBeUndefined();
  });
});
