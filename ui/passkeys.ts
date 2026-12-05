// Passkeys in the browser: a form marked data-passkey (src/ui/pages/Login.ts,
// src/ui/pages/Settings.ts) asks the browser for a passkey before it
// posts. It fetches the options ore made for this ceremony, hands them to
// navigator.credentials, puts the answer in the form's `credential` field
// as JSON (binary fields base64url), and posts the form. The server checks
// everything; this only carries the bytes.

type Purpose = "register" | "signin" | "verify";

const OPTIONS: Record<Purpose, string> = {
  register: "/api/user/passkeys/options",
  signin: "/api/auth/passkey-options?purpose=signin",
  verify: "/api/auth/passkey-options?purpose=verify",
};

export function installPasskeys(): void {
  addEventListener(
    "submit",
    (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      const purpose = form.dataset["passkey"];
      if (
        purpose !== "register" &&
        purpose !== "signin" &&
        purpose !== "verify"
      )
        return;
      event.preventDefault();
      if (form.dataset["busy"] === "1") return;
      void run(form, purpose);
    },
    true,
  );
}

async function run(form: HTMLFormElement, purpose: Purpose): Promise<void> {
  const status = form.querySelector<HTMLElement>("[data-passkey-status]");
  const button = form.querySelector<HTMLButtonElement>("button[type=submit]");
  const say = (text: string) => {
    if (status !== null) status.textContent = text;
  };
  if (
    typeof PublicKeyCredential === "undefined" ||
    navigator.credentials === undefined
  ) {
    say("This browser cannot use passkeys.");
    return;
  }
  form.dataset["busy"] = "1";
  if (button !== null) button.disabled = true;
  say("Waiting for your passkey…");
  try {
    const response = await fetch(OPTIONS[purpose], {
      headers: { accept: "application/json" },
      credentials: "same-origin",
    });
    if (!response.ok) {
      say(
        response.status === 401
          ? "This sign-in has expired: start again."
          : "ore could not start that. Reload the page and try again.",
      );
      return;
    }
    const options = (await response.json()) as Record<string, unknown>;
    const credential =
      purpose === "register"
        ? await navigator.credentials.create({
            publicKey: creationOptions(options),
          })
        : await navigator.credentials.get({
            publicKey: requestOptions(options),
          });
    if (!(credential instanceof PublicKeyCredential)) {
      say("No passkey was given.");
      return;
    }
    const field = form.elements.namedItem("credential");
    if (!(field instanceof HTMLInputElement)) return;
    field.value = JSON.stringify(encode(credential));
    say(purpose === "register" ? "Adding…" : "Signing in…");
    // submit() posts without another submit event.
    form.submit();
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    say(
      name === "NotAllowedError" || name === "AbortError"
        ? "No passkey was used. Try again when you are ready."
        : name === "InvalidStateError"
          ? "That device already holds a passkey for this account."
          : "The passkey did not work. Try again.",
    );
  } finally {
    delete form.dataset["busy"];
    if (button !== null) button.disabled = false;
  }
}

function bytes(text: unknown): Uint8Array<ArrayBuffer> {
  const base64 = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function base64url(buffer: ArrayBuffer | null): string | undefined {
  if (buffer === null) return undefined;
  let binary = "";
  for (const byte of new Uint8Array(buffer))
    binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

interface Descriptor {
  readonly type: "public-key";
  readonly id: string;
}

function descriptors(value: unknown): PublicKeyCredentialDescriptor[] {
  return Array.isArray(value)
    ? (value as Descriptor[]).map((entry) => ({
        type: "public-key",
        id: bytes(entry.id),
      }))
    : [];
}

function creationOptions(
  options: Record<string, unknown>,
): PublicKeyCredentialCreationOptions {
  const user = options["user"] as {
    id: string;
    name: string;
    displayName: string;
  };
  return {
    ...(options as unknown as PublicKeyCredentialCreationOptions),
    challenge: bytes(options["challenge"]),
    user: { ...user, id: bytes(user.id) },
    excludeCredentials: descriptors(options["excludeCredentials"]),
  };
}

function requestOptions(
  options: Record<string, unknown>,
): PublicKeyCredentialRequestOptions {
  return {
    ...(options as unknown as PublicKeyCredentialRequestOptions),
    challenge: bytes(options["challenge"]),
    allowCredentials: descriptors(options["allowCredentials"]),
  };
}

function encode(credential: PublicKeyCredential) {
  const response = credential.response;
  if (response instanceof AuthenticatorAttestationResponse)
    return {
      id: credential.id,
      type: credential.type,
      response: {
        clientDataJSON: base64url(response.clientDataJSON),
        attestationObject: base64url(response.attestationObject),
      },
    };
  const assertion = response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    type: credential.type,
    response: {
      clientDataJSON: base64url(assertion.clientDataJSON),
      authenticatorData: base64url(assertion.authenticatorData),
      signature: base64url(assertion.signature),
      userHandle: base64url(assertion.userHandle),
    },
  };
}
