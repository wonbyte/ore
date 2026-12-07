// Examples for .semguard/rules/sandboxed-user-content.dl: a function
// named bad... is caught, one named good... is not.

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
export function badNamedBody(object: { body: ReadableStream }) {
  const body = object.body;
  return new Response(body, { headers: { "content-type": "text/html" } });
}
export function badNamedInit(object: { body: ReadableStream }) {
  const init = { headers: { "content-type": "text/html" } };
  return new Response(object.body, init);
}
export function goodCopy(response: Response) {
  return new Response(response.body, response);
}
