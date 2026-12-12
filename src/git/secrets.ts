// Secret scanning (docs/how-it-works.md, "Secret scanning"): credentials
// found in the lines a change adds. Each detector matches one kind of
// credential by its documented shape, so a match is very likely the real
// thing; a match that is mostly one repeated character ("ghp_xxxx...")
// or says EXAMPLE is a placeholder and is passed over.
//
// A finding names the kind, the file and the line, and a fingerprint: the
// first 20 hex digits of the credential's SHA-256, which says which secret
// it is without saying what it is. Nothing here ever returns, logs or
// stores the credential itself.

export interface SecretDetector {
  readonly kind: string;
  // What git prints: "GitHub token".
  readonly label: string;
  readonly pattern: RegExp;
}

// Every pattern is global, and anchored by \b or a fixed prefix so it
// matches only where the credential starts.
export const DETECTORS: readonly SecretDetector[] = [
  {
    kind: "private_key",
    label: "private key",
    pattern:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g,
  },
  {
    kind: "aws_access_key",
    label: "AWS access key",
    pattern: /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g,
  },
  {
    kind: "github_token",
    label: "GitHub token",
    pattern:
      /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{82})\b/g,
  },
  {
    kind: "gitlab_token",
    label: "GitLab token",
    pattern: /\bglpat-[A-Za-z0-9_-]{20}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "slack_token",
    label: "Slack token",
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,72}\b/g,
  },
  {
    kind: "slack_webhook",
    label: "Slack webhook URL",
    pattern:
      /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{20,}/g,
  },
  {
    kind: "stripe_key",
    label: "Stripe live key",
    pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{24,99}\b/g,
  },
  {
    kind: "google_api_key",
    label: "Google API key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  },
  {
    kind: "npm_token",
    label: "npm token",
    pattern: /\bnpm_[A-Za-z0-9]{36}\b/g,
  },
  {
    kind: "pypi_token",
    label: "PyPI token",
    pattern: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/g,
  },
  {
    kind: "sendgrid_key",
    label: "SendGrid key",
    pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "anthropic_key",
    label: "Anthropic API key",
    pattern: /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{32,}/g,
  },
  {
    kind: "openai_key",
    label: "OpenAI API key",
    pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}/g,
  },
  {
    kind: "ore_token",
    label: "ore token",
    // mintPat in src/auth/pat.ts: "ore_", 16 then 40 of its alphabet;
    // and the OAuth access and refresh tokens of src/auth/oauth.ts,
    // "oreat_" and "orert_" in the same shape.
    pattern: /\bore(?:at|rt)?_[a-hjkmnp-z2-9]{16}_[a-hjkmnp-z2-9]{40}\b/g,
  },
];

export interface SecretFinding {
  readonly kind: string;
  readonly label: string;
  readonly path: string;
  // 1-based, in the file as the change leaves it.
  readonly line: number;
  readonly fingerprint: string;
}

export interface AddedLine {
  // 1-based.
  readonly number: number;
  readonly text: string;
}

// Lines longer than this are scanned up to it: minified bundles carry
// no hand-pasted credentials worth the regex time past it.
const MAX_LINE_CHARS = 20_000;

// A credential, or a placeholder in its shape: fewer than 8 distinct
// characters after the fixed prefix, or the word EXAMPLE (AWS's own
// documentation key is AKIAIOSFODNN7EXAMPLE).
export function isPlaceholder(kind: string, match: string): boolean {
  if (kind === "private_key") return false;
  if (/EXAMPLE|example/.test(match)) return true;
  const body = match.replace(/^[A-Za-z]+[_-]/, "");
  return new Set(body).size < 8;
}

export async function fingerprintOf(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return [...new Uint8Array(digest).subarray(0, 10)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// The most lines of a private key block hashed into its fingerprint: an
// RSA 4096 PEM key is about 50.
const MAX_KEY_LINES = 200;

// A private key's whole block, from its header (line `number`) through
// its END line: what tells two keys apart, since keys of one format share
// their first lines.
export function keyBlock(lines: readonly string[], number: number): string {
  const block: string[] = [];
  for (
    let index = number - 1;
    index < lines.length && block.length < MAX_KEY_LINES;
    index += 1
  ) {
    const line = lines[index] as string;
    block.push(line.trim());
    if (index > number - 1 && /-----END [A-Z ]*PRIVATE KEY/.test(line)) break;
  }
  return block.join("\n");
}

// The findings in one file's added lines, in line order; `fileLines` is
// the whole file, for a private key's block. Findings whose fingerprint is
// in `skip` (allowed ones) are passed over.
export async function scanLines(
  path: string,
  lines: readonly AddedLine[],
  fileLines: readonly string[] = [],
  skip: ReadonlySet<string> = new Set(),
): Promise<SecretFinding[]> {
  const findings: SecretFinding[] = [];
  const seen = new Set<string>(skip);
  for (const { number, text } of lines) {
    const line =
      text.length > MAX_LINE_CHARS ? text.slice(0, MAX_LINE_CHARS) : text;
    for (const detector of DETECTORS) {
      for (const match of line.matchAll(detector.pattern)) {
        const value = match[0];
        if (isPlaceholder(detector.kind, value)) continue;
        const secret =
          detector.kind === "private_key"
            ? fileLines.length >= number
              ? keyBlock(fileLines, number)
              : line
            : value;
        const fingerprint = await fingerprintOf(secret);
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        findings.push({
          kind: detector.kind,
          label: detector.label,
          path,
          line: number,
          fingerprint,
        });
      }
    }
  }
  return findings;
}
