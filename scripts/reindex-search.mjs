// Backfills ore's full-text search index (docs/how-it-works.md, "Search")
// for every repository of the given owners, plus every owner of a public
// repository on Explore. ore keeps no list of every owner, and Explore
// holds only the 250 most recently active public repositories, so an
// owner found in neither is not covered: name them in OWNERS. Run by the Maintenance workflow
// (.github/workflows/maintenance.yml); safe to run again at any time,
// since each document is simply written again.
//
// Required environment:
//   ORE_URL      ore's base URL, e.g. https://git.wonbyte.dev
//   ADMIN_TOKEN  the operator token
// Optional:
//   OWNERS       comma- or space-separated owners whose private
//                repositories should be covered too (default: none)
//
// Prints counts only: no titles, bodies or private repository names.

const base = (process.env.ORE_URL ?? "").replace(/\/+$/, "");
const token = process.env.ADMIN_TOKEN ?? "";
if (base === "" || token === "") {
  console.error("reindex-search: ORE_URL and ADMIN_TOKEN are required");
  process.exit(2);
}

async function call(method, path, body) {
  for (let attempt = 1; ; attempt += 1) {
    let response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      // A dropped connection: tried again like a 503.
      if (attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
      continue;
    }
    // ore answers 503 while the catalog is briefly unavailable.
    if ((response.status === 503 || response.status === 429) && attempt < 4) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
      continue;
    }
    return response;
  }
}

const owners = new Set(
  (process.env.OWNERS ?? "")
    .split(/[\s,]+/)
    .map((owner) => owner.trim().toLowerCase())
    .filter((owner) => owner !== ""),
);
const given = owners.size;
// Explore lists recently active public repositories, at most ten pages.
for (let page = 1; page !== null;) {
  const response = await call("GET", `/api/explore?page=${page}`);
  if (response.status !== 200) {
    console.error(`reindex-search: explore page ${page}: ${response.status}`);
    process.exit(1);
  }
  const found = await response.json();
  for (const repo of found.repos) owners.add(repo.owner);
  page = found.next;
}
console.log(
  `owners: ${owners.size} (${given} given, ${owners.size - given} more from Explore); owners in neither are not covered`,
);

let repositories = 0;
let documents = 0;
let failures = 0;
for (const owner of [...owners].sort()) {
  const listed = await call(
    "GET",
    `/admin/owners/${encodeURIComponent(owner)}/repos`,
  );
  if (listed.status !== 200) {
    console.error(`owner ${owner}: ${listed.status}`);
    await listed.body?.cancel();
    failures += 1;
    continue;
  }
  const { repos } = await listed.json();
  let ownerDocuments = 0;
  for (const name of repos) {
    let before = null;
    let ok = true;
    do {
      const response = await call("POST", "/admin/search/reindex", {
        owner,
        name,
        ...(before === null ? {} : { before }),
      });
      if (response.status !== 200) {
        const text = await response.text();
        if (response.status === 409 && text.includes("not set up")) {
          console.error("reindex-search: the search index is not set up here");
          process.exit(1);
        }
        // A repository being imported or deleted answers 404 or 409.
        console.error(
          `owner ${owner}: a repository answered ${response.status}: ${text.slice(0, 200)}`,
        );
        failures += 1;
        ok = false;
        break;
      }
      const page = await response.json();
      ownerDocuments += page.indexed;
      before = page.next;
    } while (before !== null);
    if (ok) repositories += 1;
  }
  documents += ownerDocuments;
  console.log(
    `owner ${owner}: ${repos.length} repositories, ${ownerDocuments} documents`,
  );
}
console.log(
  `reindex-search: ${repositories} repositories, ${documents} documents indexed, ${failures} failures`,
);
process.exit(failures === 0 ? 0 : 1);
