// A repository's packages (docs/how-it-works.md, "Packages" and
// "Container images"): its npm packages and its container images, with
// how to install, pull and publish them.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { GetRepo, RepoPackageList } from "../api";
import type { RepoPackages } from "../domain";
import { AppRoute } from "../routes";
import { failed, loading, repoHeader, when } from "../views";

// What npm takes as a name within a scope (src/api/npm.ts).
const NPM_NAME = /^[a-z0-9][a-z0-9._~-]*$/;

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const PackagesPage = Html.component({
  name: "PackagesPage",
  props: Schema.Struct({ owner: Schema.String, name: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    packages: {
      query: RepoPackageList,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Packages · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.Packages.href({ params: { owner, name } });
      return h.section(
        repoHeader(h, owner, name, "packages", h.queries.repo),
        h.h2("Packages"),
        AsyncResult.match(h.queries.packages, {
          onInitial: () => loading(h, "packages"),
          onFailure: (result) => failed(h, result, "packages", here),
          onSuccess: ({ value }) => [
            h.div.class("package-section").children(npmSection(value)),
            h.div.class("package-section").children(containerSection(value)),
          ],
        }),
      );

      function containerSection(value: typeof RepoPackages.Type) {
        const base = `${owner}/${name}`.toLowerCase();
        // Registry names are lowercase: a repository with capitals in its
        // name has no images.
        const named = base === `${owner}/${name}`;
        const host = value.containerRegistry;
        return [
          h.h3("Container images"),
          !named
            ? h.p
                .class("muted")
                .children(
                  "Container images are named in lowercase, so a repository whose name has capitals has none.",
                )
            : value.containers.length === 0
              ? h.div(
                  h.p
                    .class("muted")
                    .children(
                      "No container images yet. Images named ",
                      h.code(`${host}/${base}`),
                      " or ",
                      h.code(`${host}/${base}/…`),
                      " belong to this repository and pull for anyone who can read it. Sign in with a token as the password (write scope pushes), then push:",
                    ),
                  h.pre
                    .class("text")
                    .children(
                      h.code(
                        `docker login ${host} -u ${owner}\ndocker tag app ${host}/${base}:latest\ndocker push ${host}/${base}:latest`,
                      ),
                    ),
                )
              : h.ul.class("list", "packages").children(
                  value.containers.map((image) => {
                    const latest =
                      image.tags.find((tag) => tag.tag === "latest") ??
                      image.tags[0];
                    return h.li
                      .key(image.name)
                      .children(
                        h.h3(image.name),
                        h.p
                          .class("muted")
                          .children(
                            `${image.tagCount} tag${image.tagCount === 1 ? "" : "s"} · ${image.manifestCount} manifest${image.manifestCount === 1 ? "" : "s"} · updated `,
                            when(h, image.updatedAt),
                          ),
                        h.pre
                          .class("text")
                          .children(
                            h.code(
                              `docker pull ${host}/${image.name}${latest === undefined ? "" : `:${latest.tag}`}`,
                            ),
                          ),
                        image.tags.length === 0
                          ? null
                          : h.details.children(
                              h.summary("Tags"),
                              h.ul
                                .class("package-versions")
                                .children(
                                  image.tags.map((tag) =>
                                    h.li
                                      .key(tag.tag)
                                      .children(
                                        h.code(tag.tag),
                                        h.span
                                          .class("muted")
                                          .children(
                                            ` ${tag.digest.slice(0, 19)} · `,
                                          ),
                                        when(h, tag.pushedAt),
                                      ),
                                  ),
                                ),
                            ),
                      );
                  }),
                ),
        ];
      }

      function npmSection(value: typeof RepoPackages.Type) {
        {
          const registry = new URL(value.registry);
          const npmrc = `@${owner}:registry=${value.registry}\n//${registry.host}${registry.pathname}:_authToken=\${ORE_TOKEN}`;
          const setup = [
            h.p(
              "Point npm at ore for the ",
              h.code(`@${owner}`),
              " scope in your project's ",
              h.code(".npmrc"),
              ", with a token in ",
              h.code("ORE_TOKEN"),
              " (read scope installs, write scope publishes):",
            ),
            h.pre.class("text").children(h.code(npmrc)),
          ];
          return value.packages.length === 0
            ? [
                h.p.class("muted").children(
                  "No packages yet. ",
                  // npm names are lowercase: the default link works only
                  // for a repository whose name npm would take.
                  NPM_NAME.test(name)
                    ? [
                        "A package named ",
                        h.code(`@${owner}/${name}`),
                        ", or any ",
                        h.code(`@${owner}/…`),
                        " package whose package.json ",
                      ]
                    : [
                        "A ",
                        h.code(`@${owner}/…`),
                        " package whose package.json ",
                      ],
                  h.code("repository"),
                  ` names ${owner}/${name}, is linked here when first published, and installs for anyone who can read this repository.`,
                ),
                ...setup,
                h.p("Then publish from the package's directory:"),
                h.pre.class("text").children(h.code("npm publish")),
              ]
            : [
                h.ul.class("list", "packages").children(
                  value.packages.map((pkg) => {
                    const latest = pkg.distTags["latest"];
                    return h.li.key(pkg.name).children(
                      h.h3(pkg.name),
                      pkg.description === undefined
                        ? null
                        : h.p(pkg.description),
                      h.p
                        .class("muted")
                        .children(
                          latest === undefined ? "" : `latest ${latest} · `,
                          `${pkg.versionCount} version${pkg.versionCount === 1 ? "" : "s"} · updated `,
                          when(h, pkg.updatedAt),
                        ),
                      h.pre
                        .class("text")
                        .children(h.code(`npm install ${pkg.name}`)),
                      h.details.children(
                        h.summary("Versions"),
                        h.ul.class("package-versions").children(
                          pkg.versions.map((entry) =>
                            h.li.key(entry.version).children(
                              h.code(entry.version),
                              Object.entries(pkg.distTags)
                                .filter(([, v]) => v === entry.version)
                                .map(([tag]) =>
                                  h.span.key(tag).class("badge").children(tag),
                                ),
                              h.span
                                .class("muted")
                                .children(
                                  ` ${size(entry.size)} · by ${entry.by} · `,
                                ),
                              when(h, entry.publishedAt),
                            ),
                          ),
                        ),
                      ),
                    );
                  }),
                ),
                h.h3("Installing"),
                ...setup,
              ];
        }
      }
    },
  })
  .pipe(Component.provide([GetRepo.layer, RepoPackageList.layer]));
