// An Ed25519 SSH key made in the test, and git's SSH signatures with it
// (OpenSSH's SSHSIG format, namespace "git", SHA-512), as
// `git commit -S` with gpg.format=ssh writes them.

const encoder = new TextEncoder();

function sshString(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export interface SshSigner {
  // The public key as a .pub line.
  readonly publicKey: string;
  sign(payload: Uint8Array): Promise<string>;
}

export async function sshSigner(): Promise<SshSigner> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const type = encoder.encode("ssh-ed25519");
  const blob = concat([sshString(type), sshString(raw)]);
  return {
    publicKey: `ssh-ed25519 ${base64(blob)} test`,
    async sign(payload) {
      const namespace = encoder.encode("git");
      const hash = encoder.encode("sha512");
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-512", payload),
      );
      const signed = concat([
        encoder.encode("SSHSIG"),
        sshString(namespace),
        sshString(new Uint8Array()),
        sshString(hash),
        sshString(digest),
      ]);
      const signature = new Uint8Array(
        await crypto.subtle.sign("Ed25519", pair.privateKey, signed),
      );
      const version = new Uint8Array(4);
      new DataView(version.buffer).setUint32(0, 1);
      const armored = base64(
        concat([
          encoder.encode("SSHSIG"),
          version,
          sshString(blob),
          sshString(namespace),
          sshString(new Uint8Array()),
          sshString(hash),
          sshString(concat([sshString(type), sshString(signature)])),
        ]),
      );
      const lines = armored.match(/.{1,70}/g) ?? [];
      return [
        "-----BEGIN SSH SIGNATURE-----",
        ...lines,
        "-----END SSH SIGNATURE-----",
      ].join("\n");
    },
  };
}
