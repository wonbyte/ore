// The HTTP layer only ever sends GET requests.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi, ReadOnlyError, rawError } from "../src/http.mjs";
import { API_TOKEN, fakeFetch, ok } from "./fake-cloudflare.mjs";

test("refuses every method but GET, before anything is sent", async () => {
  const fake = fakeFetch({ "/accounts": ok([]) });
  const api = createApi({ apiToken: API_TOKEN, fetch: fake.fetch });
  for (const method of [
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "HEAD",
    "OPTIONS",
    "get",
  ]) {
    await assert.rejects(api.request(method, "/accounts"), ReadOnlyError);
  }
  assert.equal(fake.calls.length, 0);
});

test("sends a GET with the token as a bearer header, refusing redirects", async () => {
  const fake = fakeFetch({ "/accounts": ok([{ id: "a" }]) });
  /** @type {RequestInit | undefined} */
  let seen;
  const api = createApi({
    apiToken: API_TOKEN,
    fetch: (input, init) => {
      seen = init;
      return fake.fetch(input, init);
    },
  });
  const res = await api.get("/accounts", { per_page: "50" });
  assert.equal(res.ok, true);
  assert.deepEqual(res.result, [{ id: "a" }]);
  assert.equal(seen?.method, "GET");
  assert.equal(seen?.redirect, "error");
  assert.equal(fake.calls[0]?.headers.authorization, `Bearer ${API_TOKEN}`);
  assert.equal(fake.calls[0]?.url.searchParams.get("per_page"), "50");
});

test("turns a network failure and a non-JSON body into errors", async () => {
  const down = createApi({
    apiToken: API_TOKEN,
    fetch: async () => {
      throw new TypeError("fetch failed");
    },
  });
  const res = await down.get("/accounts");
  assert.equal(res.ok, false);
  assert.equal(res.status, 0);
  assert.match(rawError(res), /no answer from the API: fetch failed/);

  const html = createApi({
    apiToken: API_TOKEN,
    fetch: async () =>
      new Response("<html>bad gateway</html>", { status: 502 }),
  });
  const bad = await html.get("/accounts");
  assert.equal(bad.ok, false);
  assert.match(rawError(bad), /^HTTP 502: HTTP 502, not JSON: <html>/);
});
