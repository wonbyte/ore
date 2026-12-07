// Comparing secrets (CSRF values, signatures, codes) in constant time, so
// how long a refusal takes says nothing about how much of a guess was
// right. Only the lengths, which are not secret, are compared directly.

export function safeEqual(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}
