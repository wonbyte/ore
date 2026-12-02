// Reference name validation, following the rules of git check-ref-format.
// The proxy validates every ref a push names before it decides anything
// about it, so a malformed or hostile name (one that would escape a glob
// match, say) is refused at the door.

const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f ~^:?*[\\]/;

export function isValidRefName(name: string): boolean {
  if (name.length === 0 || name.length > 1024) return false;
  if (!name.startsWith("refs/")) return false;
  if (name === "@" || name.includes("@{")) return false;
  if (name.includes("..") || name.includes("//")) return false;
  if (name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock"))
    return false;
  if (FORBIDDEN_CHARS.test(name)) return false;
  for (const component of name.split("/")) {
    if (component.length === 0) return false;
    if (component.startsWith(".") || component.endsWith(".lock")) return false;
  }
  return true;
}

// Branch names as users type them ("main"), without the refs/heads/ prefix.
export function isValidBranchName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length < 256 &&
    !name.startsWith("refs/") &&
    isValidRefName(`refs/heads/${name}`)
  );
}

// Tag names as users type them ("v1.0"), without the refs/tags/ prefix.
export function isValidTagName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length < 256 &&
    !name.startsWith("refs/") &&
    isValidRefName(`refs/tags/${name}`)
  );
}

export const ZERO_OID = "0".repeat(40);

// Artifacts repositories use SHA-1 object names, so a 40 hex digit id is
// the only form a push to ore can carry.
export function isValidOid(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}

// Matches a branch rule pattern against a full ref name. A pattern names a
// branch ("main"), or a prefix with a single trailing wildcard
// ("release/*"). No other glob syntax, so the behaviour is predictable.
export function branchPatternMatches(pattern: string, ref: string): boolean {
  return refPatternMatches("refs/heads/", pattern, ref);
}

// The same syntax for tags: "v1.0", "release/*" or "*", against refs/tags/.
export function tagPatternMatches(pattern: string, ref: string): boolean {
  return refPatternMatches("refs/tags/", pattern, ref);
}

function refPatternMatches(
  prefix: string,
  pattern: string,
  ref: string,
): boolean {
  if (!ref.startsWith(prefix)) return false;
  const short = ref.slice(prefix.length);
  if (pattern.endsWith("/*")) {
    return short.startsWith(pattern.slice(0, -1));
  }
  if (pattern === "*") return true;
  return short === pattern;
}

export function isValidBranchPattern(pattern: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("/*")) return isValidBranchName(pattern.slice(0, -2));
  return isValidBranchName(pattern);
}
