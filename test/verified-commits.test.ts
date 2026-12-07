// Verified commits: a commit signed with a user's SSH key, whose
// committer email is that user's verified address, is verified on its
// page and in the lists of commits; other signatures say why not.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { basic, BASE, call, createRepo, createUser } from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";
import { sshSigner, type SshSigner } from "./helpers/ssh-signer";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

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

interface Verification {
  verified: boolean;
  reason: string;
  format: string;
  signer?: string;
  fingerprint?: string;
}

async function made(
  file: string,
  message: string,
  author: string,
  parent: string | null,
  signer: SshSigner | null,
  sign?: (payload: Uint8Array) => Promise<string>,
): Promise<{ objects: GitObject[]; oid: string }> {
  const content = await blob(`${message}\n`);
  const root = await tree([{ mode: "100644", name: file, oid: content.oid }]);
  const head = await commit({
    tree: root.oid,
    message,
    author,
    ...(parent !== null ? { parents: [parent] } : {}),
    ...(sign !== undefined
      ? { sign }
      : signer !== null
        ? { sign: (payload) => signer.sign(payload) }
        : {}),
  });
  return { objects: [head, root, content], oid: head.oid };
}

describe("verified commits", () => {
  it("verifies SSH-signed commits by their signer and address", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const signer = await sshSigner();
    const stranger = await sshSigner();
    // The owner's key, and their verified address.
    expect(
      (
        await call("POST", "/api/user/keys", {
          token: owner.token,
          body: { title: "laptop", key: signer.publicKey },
        })
      ).status,
    ).toBe(201);
    await catalog.updateEmailSettings(owner.login, (current) => ({
      ...current,
      address: "ada@example.com",
      verifiedAt: new Date().toISOString(),
    }));

    const ada = "Ada <ada@example.com>";
    const one = await made("a", "verified", ada, null, signer);
    const two = await made(
      "b",
      "other address",
      "Ada <ada@work.example>",
      one.oid,
      signer,
    );
    const three = await made("c", "unknown key", ada, two.oid, stranger);
    const four = await made(
      "d",
      "tampered",
      ada,
      three.oid,
      null,
      async (payload) =>
        signer.sign(
          new TextEncoder().encode(
            new TextDecoder().decode(payload).replace("tampered", "innocent"),
          ),
        ),
    );
    const five = await made(
      "e",
      "gpg",
      ada,
      four.oid,
      null,
      async () =>
        "-----BEGIN PGP SIGNATURE-----\n\niQEzBAABCAAdFiEE\n-----END PGP SIGNATURE-----",
    );
    const six = await made("f", "unsigned", ada, five.oid, null);
    const pushed = await call("POST", `/${repo}.git/git-receive-pack`, {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: six.oid }],
        [one, two, three, four, five, six].flatMap((c) => c.objects),
        "report-status",
      ),
    });
    await pushed.arrayBuffer();
    expect(pushed.status).toBe(200);

    const page = async (oid: string) =>
      (
        (await (
          await call("GET", `/api/repos/${repo}/commits/${oid}?patch=false`, {
            token: owner.token,
          })
        ).json()) as { verification?: Verification }
      ).verification;
    expect(await page(one.oid)).toMatchObject({
      verified: true,
      reason: "valid",
      format: "ssh",
      signer: owner.login,
    });
    expect(await page(two.oid)).toMatchObject({
      verified: false,
      reason: "email_mismatch",
    });
    expect(await page(two.oid)).not.toHaveProperty("signer");
    expect(await page(three.oid)).toMatchObject({
      verified: false,
      reason: "unknown_key",
    });
    expect(await page(three.oid)).not.toHaveProperty("signer");
    expect(await page(four.oid)).toMatchObject({
      verified: false,
      reason: "bad_signature",
    });
    expect(await page(five.oid)).toMatchObject({
      verified: false,
      reason: "unsupported",
      format: "gpg",
    });
    expect(await page(six.oid)).toBeUndefined();

    // The list shows what was read; the rest is read after the answer.
    const list = async () =>
      (
        (await (
          await call("GET", `/api/repos/${repo}/commits?ref=main`, {
            token: owner.token,
          })
        ).json()) as {
          commits: { hash: string; verification?: Verification }[];
        }
      ).commits;
    const listed = new Map(
      (await list()).map((c) => [c.hash, c.verification?.reason]),
    );
    expect(listed.get(one.oid)).toBe("valid");
    expect(listed.get(four.oid)).toBe("bad_signature");
    expect(listed.get(six.oid)).toBeUndefined();

    // The pages show it.
    const cookie = await cookieOf(owner.token);
    const html = await (
      await call("GET", `/${repo}/commit/${one.oid}`, { headers: { cookie } })
    ).text();
    expect(html).toContain('class="badge verified"');
    expect(html).toContain(`Signed by ${owner.login} with an SSH key (SHA256:`);
    const history = await (
      await call("GET", `/${repo}/commits`, { headers: { cookie } })
    ).text();
    expect(history).toContain('class="badge verified"');
    expect(history).toContain('class="badge unverified"');

    // A suspended owner's key is no longer active.
    await catalog.updateUser(owner.login, (current) => ({
      ...current,
      suspended: { at: new Date().toISOString(), by: "test" },
    }));
    const anonymous = await (
      await call("GET", `/api/repos/${repo}/commits/${one.oid}?patch=false`)
    ).json();
    expect(
      (anonymous as { verification?: Verification }).verification,
    ).toMatchObject({ verified: false, reason: "inactive_key" });
    await catalog.updateUser(owner.login, (current) => {
      const { suspended: _, ...rest } = current;
      return rest;
    });

    // A removed key verifies nothing more.
    const keys = (await (
      await call("GET", "/api/user/keys", { token: owner.token })
    ).json()) as { keys: { id: string }[] };
    await call("DELETE", `/api/user/keys/${keys.keys[0]!.id}`, {
      token: owner.token,
    });
    expect(await page(one.oid)).toMatchObject({
      verified: false,
      reason: "unknown_key",
    });
  });
});
