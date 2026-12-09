// What the web UI reads from ore's JSON API, as Schemas: those the
// bundle's own queries decode (./domain/base) and the rest (./domain/more,
// in a chunk the pages load).

export * from "./domain/base";
export * from "./domain/more";
