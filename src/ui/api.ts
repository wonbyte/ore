// The web UI client of ore's API: queries, one Query.Service each,
// re-exported from the bundle's own (./api/base, what the App prefetches)
// and the rest (./api/queries, in a chunk the pages load).

export * from "./api/base";
export * from "./api/queries";
