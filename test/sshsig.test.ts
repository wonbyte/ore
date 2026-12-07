// Commit signatures: git's SSH signatures, checked against commits that
// git and ssh-keygen signed (test/helpers/signed-commits.ts).

import { describe, expect, it } from "vitest";
import { parseSshPublicKey } from "../src/auth/sshkey";
import { splitSignature, verifySshSignature } from "../src/git/sshsig";
import { SIGNED_COMMITS } from "./helpers/signed-commits";

const bytes = (base64: string) =>
  Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

async function objectId(body: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`commit ${body.length}\0`);
  const all = new Uint8Array(header.length + body.length);
  all.set(header);
  all.set(body, header.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("commit signatures", () => {
  for (const [type, fixture] of Object.entries(SIGNED_COMMITS))
    it(`verifies a commit signed with ${type}`, async () => {
      const body = bytes(fixture.body);
      expect(await objectId(body)).toBe(fixture.sha);
      const signed = splitSignature(body);
      expect(signed?.format).toBe("ssh");
      // What was signed is the commit without its signature header.
      const payload = new TextDecoder().decode(signed!.payload);
      expect(payload).not.toContain("gpgsig");
      expect(payload).toContain(`\n\nsigned with ${type}\n`);
      const check = await verifySshSignature(
        signed!.signature,
        signed!.payload,
      );
      const key = await parseSshPublicKey(fixture.pub);
      expect(key.ok).toBe(true);
      expect(check).toEqual({
        valid: true,
        keyType: key.ok ? key.key.type : "",
        digest: key.ok ? key.key.digest : "",
        fingerprint: key.ok ? key.key.fingerprint : "",
      });
    });

  it("refuses a commit changed after it was signed", async () => {
    const body = bytes(SIGNED_COMMITS.ed25519.body);
    const signed = splitSignature(body)!;
    const changed = new TextEncoder().encode(
      new TextDecoder().decode(signed.payload).replace("Ada", "Eve"),
    );
    expect(await verifySshSignature(signed.signature, changed)).toMatchObject({
      valid: false,
    });
    // Another key's signature over the same commit names that key.
    const other = splitSignature(bytes(SIGNED_COMMITS.rsa.body))!;
    expect(
      (await verifySshSignature(other.signature, signed.payload))?.valid,
    ).toBe(false);
  });

  it("finds no signature in an unsigned commit or in a message", () => {
    const text = (s: string) => new TextEncoder().encode(s);
    expect(
      splitSignature(
        text("tree 0000\nauthor a <a@b> 1 +0000\n\nmessage\ngpgsig fake\n"),
      ),
    ).toBeNull();
    expect(
      splitSignature(
        text(
          "tree 0\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nmsg\n",
        ),
      ),
    ).toMatchObject({ format: "gpg" });
  });

  it("names nothing for a signature that is not SSHSIG", async () => {
    expect(
      await verifySshSignature(
        "-----BEGIN SSH SIGNATURE-----\nbm90IGEgc2lnbmF0dXJl\n-----END SSH SIGNATURE-----",
        new Uint8Array(),
      ),
    ).toBeNull();
  });
});
