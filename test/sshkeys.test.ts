// SSH keys: the parser against keys ssh-keygen made (and the fingerprints
// it printed for them), and the /api/user/keys API and settings forms.

import { describe, expect, it } from "vitest";
import { keyIsLive } from "../src/api/sshkeys";
import { parseSshPublicKey } from "../src/auth/sshkey";
import type { SshKeyRecord, UserRecord } from "../src/catalog/model";
import { BASE, call, createUser, type TestUser } from "./helpers/api";

// Made with ssh-keygen 9 for these tests; `ssh-keygen -lf` printed the
// fingerprints beside them.
const ED25519 =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOrDyJ1bNepzRXIj8bIlLygyKuHs98GLGUQaJW/Q7f+ test@ore";
const ED25519_FP = "SHA256:7CUaDDAOqD/VLHkMQJT+USRzuq9xBa/GPzSPE1toxFk";
const ECDSA384 =
  "ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBG0heXg+12bj1AGreVrhykU1tWwwLYzIlKj4WcD9nxiGpfWFLRdLRUcAoBKy2U56NWQe/1FfwvKw36hnPa/kTnpbelChfM7rKMzN7FSlROUKPaF1SRQyFTYuVyuibjsABQ==";
const ECDSA384_FP = "SHA256:un3IfWDMAGXldboSJO62Uk93H2SMVnn4mq18TdsZO0E";
const RSA3072 =
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQDa0PJwrlqaU0jCR+J0OOBIuZ9Tt/VX9nsFEYE0ECfabscJZVzri3AZrskE/I2XT6hwqzFl8HLxQzok9OA3EoCW64+Y/TLLmaATsa76JhY8p9EvU0yuV0ZuPzfCmVg8A6ml6efX2CBTBuI8USLdtOqCFirRVvddPA8iTYjeizx85dLy+P1RoE4vSMqAB1C750wzIAXZ3JQvUjje+UXflpRqy1TiPMXIXYFZZP+9pVwc0KcdWblYCU3RGp3phB9f37rzAju9YoDCHrQ/JHuN/BtHA8t555hy7uJIs/Z3QdRMMP0W2MraLJO4DmqYuaBh25w+4JSXERnHv3eYYEdEM0EcPiYevBqbd/5q7K7jAknzH23x7n9Pser/ZFnIer7dpsq2KdMi9NKACvYXlDyBmhwODj9F/JsBo7TQCoxkASy9hVPXvEWwa4KpIBRrpXmGMb3NrbtGmg4fKOSX91m+Gm/6YKyJ7pee1l7WmSdNPhOdSJvFYwOLf2LPMMzdyYMI//8= rsa@ore";
const RSA3072_FP = "SHA256:E5n7vcLxly0dPp+T6qNP1MNrPBGOsPDDnFZlPEGUsC8";
const RSA1024 =
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQDc5ZNhs9L0hG5+mzq2kkJSRuziLyCBjXxxKuCDsWQCK5QngUuxbQURET9Ipwd+xRKbQFWGMM2YpZH3HXrOFl8GVPj05j3d9teQMqSayGr1Yv9NWEHzXF1zlHGCoCYWXMW5Nr6jz2QD7G+AN/SaEdXIoGDHkW277SyzsmDFs4svrQ==";

const FORM = "application/x-www-form-urlencoded";

// A new Ed25519 public key line, so tests do not share keys (a key
// belongs to one user at a time).
async function freshKey(comment = ""): Promise<string> {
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
  return `ssh-ed25519 ${btoa(String.fromCharCode(...blob))} ${comment}`.trim();
}

async function keyOf(line: string) {
  const parsed = await parseSshPublicKey(line);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.key;
}

async function refusal(line: string): Promise<string> {
  const parsed = await parseSshPublicKey(line);
  if (parsed.ok) throw new Error("accepted");
  return parsed.reason;
}

function api(method: string, path: string, user: TestUser, body?: unknown) {
  return call(method, `/api/user/keys${path}`, {
    token: user.token,
    ...(body !== undefined ? { body } : {}),
  });
}

describe("SSH public keys", () => {
  it("parse ssh-keygen's keys with its fingerprints", async () => {
    expect(await keyOf(ED25519)).toMatchObject({
      type: "ssh-ed25519",
      fingerprint: ED25519_FP,
      comment: "test@ore",
    });
    expect(await keyOf(ECDSA384)).toMatchObject({
      type: "ecdsa-sha2-nistp384",
      fingerprint: ECDSA384_FP,
      comment: "",
    });
    expect(await keyOf(RSA3072)).toMatchObject({
      type: "ssh-rsa",
      fingerprint: RSA3072_FP,
      bits: 3072,
    });
    // Surrounding white space and a trailing newline are fine.
    expect((await keyOf(`  ${ED25519}\n`)).fingerprint).toBe(ED25519_FP);
  });

  it("refuse what is not a public key ore accepts", async () => {
    expect(await refusal(RSA1024)).toContain("at least 2048 bits");
    expect(await refusal("ssh-dss AAAAB3NzaC1kc3M=")).toContain("DSA");
    // Built from parts so that secret scanning, on ore's own pushes, does
    // not take this fake block (a format header, no key) for a key.
    const block = (edge: string) =>
      ["-----", edge, " OPENSSH PRIV", "ATE KEY-----"].join("");
    expect(
      await refusal(
        `${block("BEGIN")} b3BlbnNzaC1rZXktdjEAAAAA ${block("END")}`,
      ),
    ).toContain("private key");
    expect(await refusal("")).toContain("paste one public key line");
    expect(await refusal("ssh-ed25519 not*base64")).toContain("base64");
    // The blob says ssh-rsa; the line says ssh-ed25519.
    const rsaBlob = RSA3072.split(" ")[1];
    expect(await refusal(`ssh-ed25519 ${rsaBlob}`)).toContain("does not match");
    // Cut short, and with bytes after the last field.
    const edBlob = ED25519.split(" ")[1] as string;
    const bytes = Uint8Array.from(atob(edBlob), (c) => c.charCodeAt(0));
    const b64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
    expect(
      await refusal(`ssh-ed25519 ${b64(bytes.subarray(0, bytes.length - 4))}`),
    ).toContain("incomplete");
    expect(
      await refusal(
        `ssh-ed25519 ${b64(new Uint8Array([...bytes, 0, 0, 0, 0]))}`,
      ),
    ).toContain("extra data");
    // An ECDSA point of the wrong size for its curve.
    const field = (data: Uint8Array) => {
      const out = new Uint8Array(4 + data.length);
      new DataView(out.buffer).setUint32(0, data.length);
      out.set(data, 4);
      return out;
    };
    const enc = (s: string) => new TextEncoder().encode(s);
    const short = new Uint8Array([
      ...field(enc("ecdsa-sha2-nistp256")),
      ...field(enc("nistp256")),
      ...field(new Uint8Array([4])),
    ]);
    expect(await refusal(`ecdsa-sha2-nistp256 ${b64(short)}`)).toContain(
      "not a valid ECDSA key",
    );
  });
});

describe("SSH keys API", () => {
  it("adds, lists and deletes a user's keys, one owner per key", async () => {
    const user = await createUser();
    const other = await createUser();
    expect(await (await api("GET", "", user)).json()).toEqual({ keys: [] });

    const added = await api("POST", "", user, { key: ED25519 });
    expect(added.status).toBe(201);
    const key = (await added.json()) as Record<string, unknown>;
    expect(key).toMatchObject({
      title: "test@ore",
      type: "ssh-ed25519",
      fingerprint: ED25519_FP,
      key: ED25519.split(" ").slice(0, 2).join(" "),
    });
    expect(
      (await api("POST", "", user, { key: RSA3072, title: "  Laptop " }))
        .status,
    ).toBe(201);
    const listed = (await (await api("GET", "", user)).json()) as {
      keys: { title: string; fingerprint: string }[];
    };
    expect(listed.keys.map((k) => k.title)).toEqual(["test@ore", "Laptop"]);

    // The same key again, by its owner or anyone else.
    expect((await api("POST", "", user, { key: ED25519 })).status).toBe(409);
    expect((await api("POST", "", other, { key: ED25519 })).status).toBe(409);
    // Not a key, and a title too long.
    expect((await api("POST", "", user, { key: RSA1024 })).status).toBe(422);
    expect(
      (await api("POST", "", user, { key: ECDSA384, title: "x".repeat(101) }))
        .status,
    ).toBe(422);
    expect((await api("POST", "", user, { title: "no key" })).status).toBe(422);
    // A long comment stands in for the title, cut to 100 characters.
    const long = await api("POST", "", user, {
      key: await freshKey("c".repeat(150)),
    });
    expect(long.status).toBe(201);
    expect(((await long.json()) as { title: string }).title).toBe(
      "c".repeat(100),
    );

    // Deleting frees the key for someone else.
    expect((await api("DELETE", `/${String(key["id"])}`, other)).status).toBe(
      404,
    );
    expect((await api("DELETE", `/${String(key["id"])}`, user)).status).toBe(
      204,
    );
    expect((await api("DELETE", `/${String(key["id"])}`, user)).status).toBe(
      404,
    );
    expect((await api("POST", "", other, { key: ED25519 })).status).toBe(201);
  });

  it("needs an admin-scoped token to change keys, not to list them", async () => {
    const user = await createUser();
    const minted = await call("POST", "/api/user/tokens", {
      token: user.token,
      body: { scope: "write", label: "w" },
    });
    const write = {
      login: user.login,
      token: ((await minted.json()) as { token: string }).token,
    };
    expect(
      (await api("POST", "", write, { key: await freshKey() })).status,
    ).toBe(403);
    expect((await api("GET", "", write)).status).toBe(200);
    expect((await call("GET", "/api/user/keys")).status).toBe(401);
  });

  it("end when the token that added them expires", () => {
    const user = { login: "u", siteAdmin: false } as UserRecord;
    const key = {
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-02-01T00:00:00.000Z",
    } as SshKeyRecord;
    expect(keyIsLive(key, user, Date.parse("2026-01-15T00:00:00Z"))).toBe(true);
    expect(keyIsLive(key, user, Date.parse("2026-02-02T00:00:00Z"))).toBe(
      false,
    );
    const { expiresAt: _gone, ...lasting } = key;
    expect(keyIsLive(lasting, user, Date.parse("2030-01-01T00:00:00Z"))).toBe(
      true,
    );
  });

  it("ends keys added before a revoke-all, freeing them", async () => {
    const user = await createUser();
    const line = await freshKey();
    expect((await api("POST", "", user, { key: line })).status).toBe(201);
    const revoked = await call("POST", `/admin/users/${user.login}/tokens`, {
      admin: true,
      body: { revokeExisting: true },
    });
    expect(revoked.status).toBe(201);
    const revokedBody = (await revoked.json()) as Record<string, unknown>;
    const fresh = { login: user.login, token: String(revokedBody["token"]) };
    expect(revokedBody["removedSshKeys"]).toEqual([
      (await keyOf(line)).fingerprint,
    ]);
    expect(revokedBody["cleanupFailedSshKeys"]).toEqual([]);
    expect(await (await api("GET", "", fresh)).json()).toEqual({ keys: [] });
    const other = await createUser();
    expect((await api("POST", "", other, { key: line })).status).toBe(201);
  });

  it("adds and deletes keys from the settings page", async () => {
    const user = await createUser();
    const line = await freshKey();
    const { fingerprint } = await keyOf(line);
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: user.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const post = (path: string, fields: Record<string, string>) =>
      call("POST", path, {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams({ csrf, ...fields }).toString(),
      });
    const page = async () =>
      (await call("GET", "/settings", { headers: { cookie } })).text();
    expect(await page()).toContain("New SSH key");

    expect(
      (await post("/settings/keys", { key: RSA1024, title: "" })).headers.get(
        "location",
      ),
    ).toBe("/settings?error=key-invalid");
    expect(
      (await post("/settings/keys", { key: line, title: "Desk" })).headers.get(
        "location",
      ),
    ).toBe("/settings?done=key-added");
    expect(
      (await post("/settings/keys", { key: line, title: "" })).headers.get(
        "location",
      ),
    ).toBe("/settings?error=key-taken");
    const html = await page();
    expect(html).toContain("Desk");
    expect(html).toContain(fingerprint);
    const { keys } = (await (await api("GET", "", user)).json()) as {
      keys: { id: string }[];
    };
    expect(
      (await post(`/settings/keys/${keys[0]!.id}/delete`, {})).headers.get(
        "location",
      ),
    ).toBe("/settings?done=key-deleted");
    expect(await page()).toContain("No SSH keys.");
  });
});
