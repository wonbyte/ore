// Examples for .semguard/rules/sandboxed-user-content.dl: `bad` is caught, `good` is not.

export function bad(file: Blob) {
  return new Response(file.stream(), {
    headers: { "content-type": file.type },
  });
}
export function good(file: Blob) {
  return new Response(file.stream(), {
    headers: {
      "content-type": file.type,
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}
