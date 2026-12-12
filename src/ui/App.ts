// The web UI's root: the header with who is signed in, and the page the
// route picks. The server renders it into the first HTML; the browser
// hydrates it and takes over navigation.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Router, UiSchema } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";
import {
  CommitChecksQuery,
  CurrentSession,
  CurrentUser,
  GetBlob,
  GetCommit,
  GetIssue,
  GetMergeQueue,
  GetPull,
  GetRepo,
  GetStargazers,
  GetSubscription,
  GetTree,
  IssueComments,
  ItemTimeline,
  ListBranches,
  ListIssues,
  ListPinnedIssues,
  ListPulls,
  PullReviews,
  PullThreads,
  RepoLabels,
  RepoMilestones,
  RepoSymbols,
  RepoTemplates,
} from "./api/base";
import { SHORTCUTS } from "./shortcuts";
import { AppRoute } from "./routes";

// A chunk that will not load is most often from another deploy: a tab
// opened before it names chunks that are no longer served. The page is
// loaded again from the server, which names the deployed ones; at most
// once a minute, so a chunk that is truly broken shows the failure
// instead of reloading forever.
function reloadOnce(error: unknown): never {
  // The browser's, typed here: the server (no DOM types) runs this file too.
  const browser = globalThis as {
    location?: { reload(): void };
    sessionStorage?: {
      getItem(key: string): string | null;
      setItem(key: string, value: string): void;
    };
  };
  const { location, sessionStorage } = browser;
  if (location !== undefined && sessionStorage !== undefined) {
    const key = "ore:chunk-reload";
    const last = Number(sessionStorage.getItem(key) ?? 0);
    if (Date.now() - last > 60_000) {
      sessionStorage.setItem(key, String(Date.now()));
      location.reload();
    }
  }
  throw error;
}

// Each page is loaded the first time it is shown, from a chunk of its own,
// so a visit downloads and starts only the code of the pages it opens.
// The server renders a page whole; the browser adopts its nodes once the
// chunk has arrived.
const ActivityPage = Component.lazy("ActivityPage", () =>
  import("./pages/Activity")
    .catch(reloadOnce)
    .then((module) => module.ActivityPage),
);
const BlamePage = Component.lazy("BlamePage", () =>
  import("./pages/Blame").catch(reloadOnce).then((module) => module.BlamePage),
);
const SearchPage = Component.lazy("SearchPage", () =>
  import("./pages/Search")
    .catch(reloadOnce)
    .then((module) => module.SearchPage),
);
const BlobPage = Component.lazy("BlobPage", () =>
  import("./pages/Blob").catch(reloadOnce).then((module) => module.BlobPage),
);
const HomePage = Component.lazy("HomePage", () =>
  import("./pages/Home").catch(reloadOnce).then((module) => module.HomePage),
);
const IssuePage = Component.lazy("IssuePage", () =>
  import("./pages/Issues").catch(reloadOnce).then((module) => module.IssuePage),
);
const IssuesPage = Component.lazy("IssuesPage", () =>
  import("./pages/Issues")
    .catch(reloadOnce)
    .then((module) => module.IssuesPage),
);
const LabelsPage = Component.lazy("LabelsPage", () =>
  import("./pages/Labels")
    .catch(reloadOnce)
    .then((module) => module.LabelsPage),
);
const SecurityPage = Component.lazy("SecurityPage", () =>
  import("./pages/Security")
    .catch(reloadOnce)
    .then((module) => module.SecurityPage),
);
const JoinPage = Component.lazy("JoinPage", () =>
  import("./pages/Join").catch(reloadOnce).then((module) => module.JoinPage),
);
const AdminPage = Component.lazy("AdminPage", () =>
  import("./pages/Admin").catch(reloadOnce).then((module) => module.AdminPage),
);
const LoginPage = Component.lazy("LoginPage", () =>
  import("./pages/Login").catch(reloadOnce).then((module) => module.LoginPage),
);
const LoginVerifyPage = Component.lazy("LoginVerifyPage", () =>
  import("./pages/Login")
    .catch(reloadOnce)
    .then((module) => module.LoginVerifyPage),
);
const AgentPage = Component.lazy("AgentPage", () =>
  import("./pages/Agent").catch(reloadOnce).then((module) => module.AgentPage),
);
const OrgAuditPage = Component.lazy("OrgAuditPage", () =>
  import("./pages/Org").catch(reloadOnce).then((module) => module.OrgAuditPage),
);
const OrgMembersPage = Component.lazy("OrgMembersPage", () =>
  import("./pages/Org")
    .catch(reloadOnce)
    .then((module) => module.OrgMembersPage),
);
const UploadPage = Component.lazy("UploadPage", () =>
  import("./pages/Upload")
    .catch(reloadOnce)
    .then((module) => module.UploadPage),
);
const OrgTeamPage = Component.lazy("OrgTeamPage", () =>
  import("./pages/Team").catch(reloadOnce).then((module) => module.OrgTeamPage),
);
const OwnerPage = Component.lazy("OwnerPage", () =>
  import("./pages/Owner").catch(reloadOnce).then((module) => module.OwnerPage),
);
const PullPage = Component.lazy("PullPage", () =>
  import("./pages/Pulls").catch(reloadOnce).then((module) => module.PullPage),
);
const PullsPage = Component.lazy("PullsPage", () =>
  import("./pages/Pulls").catch(reloadOnce).then((module) => module.PullsPage),
);
const BranchesPage = Component.lazy("BranchesPage", () =>
  import("./pages/History")
    .catch(reloadOnce)
    .then((module) => module.BranchesPage),
);
const CommitsPage = Component.lazy("CommitsPage", () =>
  import("./pages/History")
    .catch(reloadOnce)
    .then((module) => module.CommitsPage),
);
const CheckPage = Component.lazy("CheckPage", () =>
  import("./pages/Checks").catch(reloadOnce).then((module) => module.CheckPage),
);
const CommitPage = Component.lazy("CommitPage", () =>
  import("./pages/Commit")
    .catch(reloadOnce)
    .then((module) => module.CommitPage),
);
const FileEditPage = Component.lazy("FileEditPage", () =>
  import("./pages/FileEdit")
    .catch(reloadOnce)
    .then((module) => module.FileEditPage),
);
const WorkspacePage = Component.lazy("WorkspacePage", () =>
  import("./pages/Workspace")
    .catch(reloadOnce)
    .then((module) => module.WorkspacePage),
);
const ComparePage = Component.lazy("ComparePage", () =>
  import("./pages/Compare")
    .catch(reloadOnce)
    .then((module) => module.ComparePage),
);
const ForkPage = Component.lazy("ForkPage", () =>
  import("./pages/Fork").catch(reloadOnce).then((module) => module.ForkPage),
);
const ForksPage = Component.lazy("ForksPage", () =>
  import("./pages/Fork").catch(reloadOnce).then((module) => module.ForksPage),
);
const GeneratePage = Component.lazy("GeneratePage", () =>
  import("./pages/Fork")
    .catch(reloadOnce)
    .then((module) => module.GeneratePage),
);
const MilestonesPage = Component.lazy("MilestonesPage", () =>
  import("./pages/Milestones")
    .catch(reloadOnce)
    .then((module) => module.MilestonesPage),
);
const ProjectPage = Component.lazy("ProjectPage", () =>
  import("./pages/Projects")
    .catch(reloadOnce)
    .then((module) => module.ProjectPage),
);
const ProjectsPage = Component.lazy("ProjectsPage", () =>
  import("./pages/Projects")
    .catch(reloadOnce)
    .then((module) => module.ProjectsPage),
);
const SavedRepliesPage = Component.lazy("SavedRepliesPage", () =>
  import("./pages/SavedReplies")
    .catch(reloadOnce)
    .then((module) => module.SavedRepliesPage),
);
const InsightsPage = Component.lazy("InsightsPage", () =>
  import("./pages/Insights")
    .catch(reloadOnce)
    .then((module) => module.InsightsPage),
);
const PackagesPage = Component.lazy("PackagesPage", () =>
  import("./pages/Packages")
    .catch(reloadOnce)
    .then((module) => module.PackagesPage),
);
const WikiEditPage = Component.lazy("WikiEditPage", () =>
  import("./pages/Wiki")
    .catch(reloadOnce)
    .then((module) => module.WikiEditPage),
);
const WikiHistoryPage = Component.lazy("WikiHistoryPage", () =>
  import("./pages/Wiki")
    .catch(reloadOnce)
    .then((module) => module.WikiHistoryPage),
);
const WikiHomePage = Component.lazy("WikiHomePage", () =>
  import("./pages/Wiki")
    .catch(reloadOnce)
    .then((module) => module.WikiHomePage),
);
const WikiPageView = Component.lazy("WikiPageView", () =>
  import("./pages/Wiki")
    .catch(reloadOnce)
    .then((module) => module.WikiPageView),
);
const DiscussionFormPage = Component.lazy("DiscussionFormPage", () =>
  import("./pages/Discussions")
    .catch(reloadOnce)
    .then((module) => module.DiscussionFormPage),
);
const DiscussionPage = Component.lazy("DiscussionPage", () =>
  import("./pages/Discussions")
    .catch(reloadOnce)
    .then((module) => module.DiscussionPage),
);
const DiscussionsPage = Component.lazy("DiscussionsPage", () =>
  import("./pages/Discussions")
    .catch(reloadOnce)
    .then((module) => module.DiscussionsPage),
);
const StargazersPage = Component.lazy("StargazersPage", () =>
  import("./pages/Stars")
    .catch(reloadOnce)
    .then((module) => module.StargazersPage),
);
const StarsPage = Component.lazy("StarsPage", () =>
  import("./pages/Stars").catch(reloadOnce).then((module) => module.StarsPage),
);
const ExplorePage = Component.lazy("ExplorePage", () =>
  import("./pages/Explore")
    .catch(reloadOnce)
    .then((module) => module.ExplorePage),
);
const StatusPage = Component.lazy("StatusPage", () =>
  import("./pages/Status")
    .catch(reloadOnce)
    .then((module) => module.StatusPage),
);
const GistEditPage = Component.lazy("GistEditPage", () =>
  import("./pages/Gists")
    .catch(reloadOnce)
    .then((module) => module.GistEditPage),
);
const GistPage = Component.lazy("GistPage", () =>
  import("./pages/Gists").catch(reloadOnce).then((module) => module.GistPage),
);
const GistRevisionsPage = Component.lazy("GistRevisionsPage", () =>
  import("./pages/Gists")
    .catch(reloadOnce)
    .then((module) => module.GistRevisionsPage),
);
const GistsPage = Component.lazy("GistsPage", () =>
  import("./pages/Gists").catch(reloadOnce).then((module) => module.GistsPage),
);
const UserGistsPage = Component.lazy("UserGistsPage", () =>
  import("./pages/Gists")
    .catch(reloadOnce)
    .then((module) => module.UserGistsPage),
);
const SiteSearchPage = Component.lazy("SiteSearchPage", () =>
  import("./pages/SiteSearch")
    .catch(reloadOnce)
    .then((module) => module.SiteSearchPage),
);
const NotificationsPage = Component.lazy("NotificationsPage", () =>
  import("./pages/Notifications")
    .catch(reloadOnce)
    .then((module) => module.NotificationsPage),
);
const WorkPage = Component.lazy("WorkPage", () =>
  import("./pages/Work").catch(reloadOnce).then((module) => module.WorkPage),
);
const NewReleasePage = Component.lazy("NewReleasePage", () =>
  import("./pages/Releases")
    .catch(reloadOnce)
    .then((module) => module.NewReleasePage),
);
const ReleasePage = Component.lazy("ReleasePage", () =>
  import("./pages/Releases")
    .catch(reloadOnce)
    .then((module) => module.ReleasePage),
);
const ReleasesPage = Component.lazy("ReleasesPage", () =>
  import("./pages/Releases")
    .catch(reloadOnce)
    .then((module) => module.ReleasesPage),
);
const CiBisectPage = Component.lazy("CiBisectPage", () =>
  import("./pages/Ci").catch(reloadOnce).then((module) => module.CiBisectPage),
);
const CiRunPage = Component.lazy("CiRunPage", () =>
  import("./pages/Ci").catch(reloadOnce).then((module) => module.CiRunPage),
);
const CiRunsPage = Component.lazy("CiRunsPage", () =>
  import("./pages/Ci").catch(reloadOnce).then((module) => module.CiRunsPage),
);
const CiTestsPage = Component.lazy("CiTestsPage", () =>
  import("./pages/Ci").catch(reloadOnce).then((module) => module.CiTestsPage),
);
const EnvironmentsPage = Component.lazy("EnvironmentsPage", () =>
  import("./pages/Environments")
    .catch(reloadOnce)
    .then((module) => module.EnvironmentsPage),
);
const GithubImportPage = Component.lazy("GithubImportPage", () =>
  import("./pages/GithubImport")
    .catch(reloadOnce)
    .then((module) => module.GithubImportPage),
);
const EditPage = Component.lazy("EditPage", () =>
  import("./pages/Edit").catch(reloadOnce).then((module) => module.EditPage),
);
const PullCommitsPage = Component.lazy("PullCommitsPage", () =>
  import("./pages/PullChanges")
    .catch(reloadOnce)
    .then((module) => module.PullCommitsPage),
);
const PullFilesPage = Component.lazy("PullFilesPage", () =>
  import("./pages/PullChanges")
    .catch(reloadOnce)
    .then((module) => module.PullFilesPage),
);
const SettingsPage = Component.lazy("SettingsPage", () =>
  import("./pages/Settings")
    .catch(reloadOnce)
    .then((module) => module.SettingsPage),
);
const RepoDeletePage = Component.lazy("RepoDeletePage", () =>
  import("./pages/RepoSettings")
    .catch(reloadOnce)
    .then((module) => module.RepoDeletePage),
);
const RepoSettingsPage = Component.lazy("RepoSettingsPage", () =>
  import("./pages/RepoSettings")
    .catch(reloadOnce)
    .then((module) => module.RepoSettingsPage),
);
const TreePage = Component.lazy("TreePage", () =>
  import("./pages/Repo").catch(reloadOnce).then((module) => module.TreePage),
);

// The same pages for Router.prefetch, which loads a page's chunk when a
// link to it is hovered or focused: a load that fails there is only a
// prefetch missed, and must not reload the page the user is on.
const PrefetchedTreePage = Component.lazy("TreePage", () =>
  import("./pages/Repo").then((module) => module.TreePage),
);
const PrefetchedBlobPage = Component.lazy("BlobPage", () =>
  import("./pages/Blob").then((module) => module.BlobPage),
);
const PrefetchedPullsPage = Component.lazy("PullsPage", () =>
  import("./pages/Pulls").then((module) => module.PullsPage),
);
const PrefetchedPullPage = Component.lazy("PullPage", () =>
  import("./pages/Pulls").then((module) => module.PullPage),
);
const PrefetchedIssuesPage = Component.lazy("IssuesPage", () =>
  import("./pages/Issues").then((module) => module.IssuesPage),
);
const PrefetchedIssuePage = Component.lazy("IssuePage", () =>
  import("./pages/Issues").then((module) => module.IssuePage),
);
const PrefetchedCommitPage = Component.lazy("CommitPage", () =>
  import("./pages/Commit").then((module) => module.CommitPage),
);

// The props of the pages most often opened, shared by the view and the
// prefetch that loads their data when a link to them is hovered.
type RouteOf<T extends AppRoute["_tag"]> = Extract<AppRoute, { _tag: T }>;
const treeProps = (r: RouteOf<"Tree">) => ({
  ...r.params,
  ref: r.search.ref,
  path: r.search.path ?? "",
});
const blobProps = (r: RouteOf<"Blob">) => ({
  ...r.params,
  ref: r.search.ref,
  path: r.search.path ?? "",
  symbol: r.search.symbol,
  error: r.search.error,
});
const pullsProps = (r: RouteOf<"Pulls">) => ({
  ...r.params,
  state: r.search.state ?? "open",
  before: r.search.before,
  error: r.search.error,
  // An empty filter field is no filter.
  author: r.search.author?.trim() || undefined,
  base: r.search.base?.trim() || undefined,
});
const pullProps = (r: RouteOf<"Pull">) => ({
  ...r.params,
  error: r.search.error,
});
const issuesProps = (r: RouteOf<"Issues">) => ({
  ...r.params,
  state: r.search.state ?? "open",
  before: r.search.before,
  error: r.search.error,
  // An empty filter field is no filter.
  // Label names as the API reads them: split on commas.
  labels:
    (r.search.labels ?? "")
      .split(",")
      .map((label) => label.trim())
      .filter((label) => label !== "")
      .join(",") || undefined,
  assignee: r.search.assignee?.trim() || undefined,
  author: r.search.author?.trim() || undefined,
  milestone: r.search.milestone?.trim() || undefined,
});
const issueProps = (r: RouteOf<"Issue">) => ({
  ...r.params,
  error: r.search.error,
});

// Hovering, focusing or touching a link to one of these pages loads its
// data, so following the link shows it at once.
const PREFETCHED = AppRoute.subset([
  "Tree",
  "Blob",
  "Pulls",
  "Pull",
  "Issues",
  "Issue",
  "Commit",
]);

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
});

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute }),
  message: AppMessage,
  queries: { me: { query: CurrentUser, args: () => ({}) } },
})
  .make({
    init: ($) => ({ route: $.props.route }),
    update: (_, { route }) => ({ route }),
    subscriptions: ({ model }) => [
      Router.subscription(AppRoute, model.route, (route) =>
        AppMessage.ChangedRoute({ route }),
      ),
      Router.prefetch(PREFETCHED, {
        Tree: (r) => [Router.page(PrefetchedTreePage, treeProps(r))],
        Blob: (r) => [Router.page(PrefetchedBlobPage, blobProps(r))],
        Pulls: (r) => [Router.page(PrefetchedPullsPage, pullsProps(r))],
        Pull: (r) => [Router.page(PrefetchedPullPage, pullProps(r))],
        Issues: (r) => [Router.page(PrefetchedIssuesPage, issuesProps(r))],
        Issue: (r) => [Router.page(PrefetchedIssuePage, issueProps(r))],
        Commit: (r) => [Router.page(PrefetchedCommitPage, r.params)],
      }),
    ],
    head: () => [
      Head.titleTemplate((title) => `${title} · ore`),
      HtmlHead.lang("en"),
    ],
    view: (h, { route }) =>
      h.div.class("app").children(
        // The first Tab stop: past the header to the page itself.
        h.a
          .class("skip-link")
          .attr("href", "#main")
          .children("Skip to content"),
        h.header.class("top").children(
          h.a
            .class("brand")
            .attr("href", AppRoute.Home.href())
            .attr("data-hotkey", "g h")
            .children(h.span.class("logo").attr("aria-hidden", "true"), "ore"),
          h.nav
            .class("top-links")
            .attr("aria-label", "Site")
            .children(
              h.a
                .class("explore-link")
                .attr("href", AppRoute.Explore.href({ search: {} }))
                .attr("data-hotkey", "g e")
                .children("Explore"),
              AsyncResult.isSuccess(h.queries.me) && h.queries.me.value !== null
                ? h.a
                    .class("explore-link")
                    .attr("href", AppRoute.Work.href({ search: {} }))
                    .attr("data-hotkey", "g w")
                    .children("Your work")
                : null,
              h.a
                .class("explore-link")
                .attr("href", AppRoute.Gists.href({ search: {} }))
                .attr("data-hotkey", "g g")
                .children("Gists"),
            ),
          // Search across ore; a plain GET form, so it works before the
          // page's script runs.
          h.form
            .class("site-search")
            .attrs({ method: "get", action: "/search", role: "search" })
            .children(
              h.input.attrs({
                type: "search",
                name: "q",
                placeholder: "Search ore",
                "aria-label": "Search ore",
                autocomplete: "off",
                "data-hotkey": "s",
                ...(route._tag === "SiteSearch" && route.search.q !== undefined
                  ? { value: route.search.q }
                  : {}),
              }),
            ),
          // Opens the command palette (ui/palette.ts); shown once the
          // script that runs it has loaded.
          h.button
            .class("quiet", "palette-button")
            .attrs({
              type: "button",
              "data-open-palette": "",
              title: "Command palette",
            })
            // Its name holds the key it shows (WCAG 2.5.3, label in name):
            // "Open the command palette Ctrl K".
            .children(
              h.span
                .class("visually-hidden")
                .children("Open the command palette "),
              h.kbd("Ctrl K"),
            ),
          AsyncResult.match(h.queries.me, {
            onInitial: () => null,
            onFailure: () => null,
            onSuccess: ({ value }) =>
              value === null
                ? route._tag === "Login" || route._tag === "LoginVerify"
                  ? null
                  : h.a
                      .attr(
                        "href",
                        AppRoute.Login.href({
                          search: { next: AppRoute.print(route) },
                        }),
                      )
                      .children("Sign in")
                : h.div.class("who").children(
                    h.a
                      .class("me")
                      .attr(
                        "href",
                        AppRoute.Owner.href({
                          params: { owner: value.user.login },
                        }),
                      )
                      .children(
                        h.span
                          .class("avatar")
                          .attr("aria-hidden", "true")
                          .children(value.user.login.slice(0, 1).toUpperCase()),
                        h.span.class("login").children(value.user.login),
                      ),
                    h.a
                      .attr("href", AppRoute.Settings.href({ search: {} }))
                      .children("Settings"),
                    // A plain form: signing out ends the session on the
                    // server and reloads the page.
                    h.form
                      .attr("method", "post")
                      .attr("action", "/logout")
                      .children(
                        h.button
                          .class("quiet")
                          .attr("type", "submit")
                          .children("Sign out"),
                      ),
                  ),
          }),
        ),
        h.main
          .attr("id", "main")
          .attr("tabindex", "-1")
          .children(
            AppRoute.match(route, {
              Home: (r) =>
                HomePage(h, {
                  key: AppRoute.printPath(r),
                  props: { error: r.search.error, done: r.search.done },
                }),
              Login: (r) =>
                LoginPage(h, {
                  key: AppRoute.printPath(r),
                  props: { error: r.search.error, next: r.search.next },
                }),
              Admin: (r) =>
                AdminPage(h, {
                  key: AppRoute.printPath(r),
                  props: {
                    error: r.search.error,
                    done: r.search.done,
                    after: r.search.after,
                  },
                }),
              Join: (r) =>
                JoinPage(h, {
                  key: AppRoute.printPath(r),
                  props: { error: r.search.error },
                }),
              LoginVerify: (r) =>
                LoginVerifyPage(h, {
                  key: AppRoute.printPath(r),
                  props: { error: r.search.error, next: r.search.next },
                }),
              Settings: (r) =>
                SettingsPage(h, {
                  key: AppRoute.printPath(r),
                  props: { error: r.search.error, done: r.search.done },
                }),
              SavedReplies: (r) =>
                SavedRepliesPage(h, {
                  key: AppRoute.printPath(r),
                  props: { error: r.search.error, done: r.search.done },
                }),
              Notifications: (r) =>
                NotificationsPage(h, { key: AppRoute.print(r), props: {} }),
              Work: (r) =>
                WorkPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    kind: r.search.kind,
                    role: r.search.role,
                    state: r.search.state,
                    before: r.search.before,
                  },
                }),
              Explore: (r) =>
                ExplorePage(h, {
                  key: AppRoute.print(r),
                  props: { topic: r.search.topic, page: r.search.page },
                }),
              Status: () => StatusPage(h, { key: "status", props: {} }),
              SiteSearch: (r) =>
                SiteSearchPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    // An empty field is no query.
                    q: r.search.q === "" ? undefined : r.search.q,
                    // From the header, with no type: repo: and is: ask for
                    // issues and pull requests.
                    type:
                      r.search.type ??
                      (/(^|\s)(repo|is):/i.test(r.search.q ?? "")
                        ? "issues"
                        : "repositories"),
                    before: r.search.before,
                    offset: r.search.offset,
                  },
                }),
              Stars: (r) =>
                StarsPage(h, {
                  key: AppRoute.print(r),
                  props: { before: r.search.before },
                }),
              Releases: (r) =>
                ReleasesPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    error: r.search.error,
                    done: r.search.done,
                  },
                }),
              NewRelease: (r) =>
                NewReleasePage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, error: r.search.error },
                }),
              Release: (r) =>
                ReleasePage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    error: r.search.error,
                    done: r.search.done,
                  },
                }),
              Projects: (r) =>
                ProjectsPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    state: r.search.state ?? "open",
                    error: r.search.error,
                    done: r.search.done,
                  },
                }),
              Project: (r) =>
                ProjectPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    error: r.search.error,
                    done: r.search.done,
                  },
                }),
              Milestones: (r) =>
                MilestonesPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    state: r.search.state ?? "open",
                    error: r.search.error,
                    done: r.search.done,
                  },
                }),
              Gists: (r) =>
                GistsPage(h, {
                  key: AppRoute.print(r),
                  props: { done: r.search.done },
                }),
              GistNew: (r) =>
                GistEditPage(h, {
                  key: AppRoute.print(r),
                  props: { error: r.search.error },
                }),
              UserGists: (r) =>
                UserGistsPage(h, {
                  key: AppRoute.print(r),
                  props: { login: r.params.login, done: r.search.done },
                }),
              Gist: (r) =>
                GistPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    version: r.search.version,
                    error: r.search.error,
                  },
                }),
              GistEdit: (r) =>
                GistEditPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, error: r.search.error },
                }),
              GistRevisions: (r) =>
                GistRevisionsPage(h, {
                  key: AppRoute.print(r),
                  props: r.params,
                }),
              Owner: (r) =>
                OwnerPage(h, {
                  key: AppRoute.printPath(r),
                  props: { owner: r.params.owner },
                }),
              Repo: (r) =>
                TreePage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, ref: undefined, path: "" },
                }),
              Tree: (r) =>
                TreePage(h, { key: AppRoute.print(r), props: treeProps(r) }),
              Blob: (r) =>
                BlobPage(h, { key: AppRoute.print(r), props: blobProps(r) }),
              Search: (r) =>
                SearchPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    // An empty field is no query; the text is searched as
                    // typed, spaces included.
                    q: r.search.q === "" ? undefined : r.search.q,
                    ref: r.search.ref?.trim() || undefined,
                    path: r.search.path?.trim() || undefined,
                    sensitive: r.search.case === "sensitive",
                  },
                }),
              Blame: (r) =>
                BlamePage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    ref: r.search.ref,
                    path: r.search.path ?? "",
                  },
                }),
              Pulls: (r) =>
                PullsPage(h, {
                  key: AppRoute.printPath(r),
                  props: pullsProps(r),
                }),
              Pull: (r) =>
                PullPage(h, {
                  key: AppRoute.printPath(r),
                  props: pullProps(r),
                }),
              Issues: (r) =>
                IssuesPage(h, {
                  key: AppRoute.printPath(r),
                  props: issuesProps(r),
                }),
              Issue: (r) =>
                IssuePage(h, {
                  key: AppRoute.printPath(r),
                  props: issueProps(r),
                }),
              IssueEdit: (r) =>
                EditPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, kind: "issue", error: r.search.error },
                }),
              IssueCommentEdit: (r) =>
                EditPage(h, {
                  key: AppRoute.printPath(r),
                  props: {
                    ...r.params,
                    kind: "comment",
                    error: r.search.error,
                  },
                }),
              PullEdit: (r) =>
                EditPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, kind: "pull", error: r.search.error },
                }),
              Activity: (r) =>
                ActivityPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, ...r.search },
                }),
              ThreadEdit: (r) =>
                EditPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, kind: "thread", error: r.search.error },
                }),
              ThreadReplyEdit: (r) =>
                EditPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, kind: "reply", error: r.search.error },
                }),
              CiRuns: (r) =>
                CiRunsPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, error: r.search.error },
                }),
              Environments: (r) =>
                EnvironmentsPage(h, {
                  key: AppRoute.printPath(r),
                  props: {
                    ...r.params,
                    error: r.search.error,
                    done: r.search.done,
                  },
                }),
              CiRun: (r) =>
                CiRunPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, error: r.search.error },
                }),
              CiBisect: (r) =>
                CiBisectPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, error: r.search.error },
                }),
              CiTests: (r) =>
                CiTestsPage(h, {
                  key: AppRoute.printPath(r),
                  props: r.params,
                }),
              Commits: (r) =>
                CommitsPage(h, {
                  key: AppRoute.print(r),
                  // An empty ref is no ref: the default branch.
                  props: {
                    ...r.params,
                    ref: r.search.ref || undefined,
                    from: r.search.from || undefined,
                    // As the API reads it: "/" or "a/" is the same as none or "a".
                    path: r.search.path?.replace(/^\/+|\/+$/g, "") || undefined,
                  },
                }),
              Compare: (r) =>
                ComparePage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    // An empty field is no side.
                    base: r.search.base?.trim() || undefined,
                    head: r.search.head?.trim() || undefined,
                    error: r.search.error,
                  },
                }),
              Stargazers: (r) =>
                StargazersPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, before: r.search.before },
                }),
              Wiki: (r) =>
                WikiHomePage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, done: r.search.done },
                }),
              WikiNew: (r) =>
                WikiEditPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    title: r.search.title,
                    error: r.search.error,
                  },
                }),
              WikiPage: (r) =>
                WikiPageView(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    version: r.search.version,
                    error: r.search.error,
                  },
                }),
              WikiEdit: (r) =>
                WikiEditPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, error: r.search.error },
                }),
              WikiHistory: (r) =>
                WikiHistoryPage(h, {
                  key: AppRoute.print(r),
                  props: r.params,
                }),
              Discussions: (r) =>
                DiscussionsPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, ...r.search },
                }),
              DiscussionNew: (r) =>
                DiscussionFormPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, ...r.search },
                }),
              Discussion: (r) =>
                DiscussionPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, ...r.search },
                }),
              DiscussionEdit: (r) =>
                DiscussionFormPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, ...r.search },
                }),
              Packages: (r) =>
                PackagesPage(h, {
                  key: AppRoute.print(r),
                  props: r.params,
                }),
              Insights: (r) =>
                InsightsPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, ref: r.search.ref || undefined },
                }),
              Forks: (r) =>
                ForksPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, before: r.search.before },
                }),
              RepoFork: (r) =>
                ForkPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, error: r.search.error },
                }),
              RepoGenerate: (r) =>
                GeneratePage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, error: r.search.error },
                }),
              FileEdit: (r) =>
                FileEditPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    ref: r.search.ref,
                    path: r.search.path ?? "",
                    editing: true,
                    error: r.search.error,
                  },
                }),
              Workspace: (r) =>
                WorkspacePage(h, {
                  // One instance per branch: moving between its files keeps
                  // the changes in the page's model.
                  key: `workspace:${r.params.owner}/${r.params.name}:${r.search.ref ?? ""}:${r.search.done ?? ""}`,
                  props: { ...r.params, ...r.search },
                }),
              FileNew: (r) =>
                FileEditPage(h, {
                  key: AppRoute.print(r),
                  props: {
                    ...r.params,
                    ref: r.search.ref,
                    path: r.search.dir ?? "",
                    editing: false,
                    error: r.search.error,
                  },
                }),
              FileUpload: (r) =>
                UploadPage(h, {
                  key: AppRoute.print(r),
                  props: { ...r.params, ...r.search },
                }),
              Commit: (r) =>
                CommitPage(h, { key: AppRoute.printPath(r), props: r.params }),
              Check: (r) =>
                CheckPage(h, { key: AppRoute.printPath(r), props: r.params }),
              Branches: (r) =>
                BranchesPage(h, {
                  key: AppRoute.printPath(r),
                  props: {
                    ...r.params,
                    error: r.search.error,
                    done: r.search.done,
                  },
                }),
              PullCommits: (r) =>
                PullCommitsPage(h, {
                  key: AppRoute.printPath(r),
                  props: r.params,
                }),
              PullFiles: (r) =>
                PullFilesPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, ...r.search },
                }),
              Labels: (r) =>
                LabelsPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, ...r.search },
                }),
              Security: (r) =>
                SecurityPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, ...r.search },
                }),
              OrgMembers: (r) =>
                OrgMembersPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, ...r.search },
                }),
              Agent: (r) =>
                AgentPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, ...r.search },
                }),
              OrgAudit: (r) =>
                OrgAuditPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, ...r.search },
                }),
              OrgTeam: (r) =>
                OrgTeamPage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, ...r.search },
                }),
              RepoDelete: (r) =>
                RepoDeletePage(h, {
                  key: AppRoute.printPath(r),
                  props: { ...r.params, ...r.search },
                }),
              GithubImport: (r) =>
                GithubImportPage(h, {
                  key: AppRoute.printPath(r),
                  props: {
                    ...r.params,
                    error: r.search.error,
                    done: r.search.done,
                  },
                }),
              RepoSettings: (r) =>
                RepoSettingsPage(h, {
                  key: AppRoute.printPath(r),
                  props: {
                    ...r.params,
                    error: r.search.error,
                    done: r.search.done,
                  },
                }),
              NotFound: () =>
                h.section(
                  h.h1("Page not found"),
                  h.p(
                    h.a.attr("href", AppRoute.Home.href()).children("Go home"),
                  ),
                ),
            }),
          ),
        h.footer.class("site-footer").children(
          h.a.attr("href", AppRoute.Status.href()).children("Status"),
          // Shown once the script runs, which is what handles the keys.
          h.button
            .class("quiet", "kbd-hint")
            .attr("type", "button")
            .attr("data-show-shortcuts", "")
            .children("Keyboard shortcuts ", h.kbd("?")),
        ),
        shortcutsDialog(h),
        paletteDialog(h),
      ),
  })
  .pipe(
    Component.provide([
      CurrentUser.layer,
      // What the prefetched pages' queries read: a prefetch runs in the
      // App's context, so they are provided here as well as on each page.
      CurrentSession.layer,
      GetBlob.layer,
      GetRepo.layer,
      GetStargazers.layer,
      GetSubscription.layer,
      GetTree.layer,
      RepoSymbols.layer,
      GetMergeQueue.layer,
      GetPull.layer,
      ItemTimeline.layer,
      ListBranches.layer,
      ListPulls.layer,
      PullReviews.layer,
      PullThreads.layer,
      RepoTemplates.layer,
      GetIssue.layer,
      IssueComments.layer,
      ListIssues.layer,
      ListPinnedIssues.layer,
      RepoLabels.layer,
      RepoMilestones.layer,
      CommitChecksQuery.layer,
      GetCommit.layer,
    ]),
  );

// The command palette Ctrl+K opens (ui/palette.ts), which fills the list
// as the field is typed in. Its form keeps Enter from submitting.
function paletteDialog<Msg>(h: Html.H<Msg>) {
  return h.dialog
    .class("palette")
    .attr("id", "palette")
    .attr("aria-label", "Command palette")
    .children(
      h.form
        .attr("method", "dialog")
        .class("palette-form")
        .children(
          h.input.attrs({
            id: "palette-input",
            type: "text",
            role: "combobox",
            "aria-expanded": "true",
            "aria-controls": "palette-list",
            "aria-autocomplete": "list",
            "aria-label": "Command or search",
            placeholder: "Go to a page, run a command, or search",
            autocomplete: "off",
            spellcheck: "false",
          }),
        ),
      h.ul
        .class("palette-list")
        .attr("id", "palette-list")
        .attr("role", "listbox")
        .attr("aria-label", "Commands"),
      h.p
        .class("palette-foot")
        .children(
          h.kbd("↑"),
          h.kbd("↓"),
          " to move · ",
          h.kbd("Enter"),
          " to go · ",
          h.kbd("Esc"),
          " to close",
        ),
    );
}

// The help dialog "?" opens (ui/shortcuts.ts): every shortcut, by group.
// Closed until then. Its Close button is closed by that script too: a
// `method="dialog"` form would not do, since Effect UI cancels the submit
// of every form it renders that has no handler.
function shortcutsDialog<Msg>(h: Html.H<Msg>) {
  return h.dialog
    .class("shortcuts")
    .attr("id", "shortcuts")
    .attr("aria-labelledby", "shortcuts-title")
    .children(
      h.div
        .class("shortcuts-head")
        .children(
          h.h2.attr("id", "shortcuts-title").children("Keyboard shortcuts"),
          h.button
            .class("quiet")
            .attr("type", "button")
            .attr("data-close-dialog", "")
            .children("Close"),
        ),
      h.div
        .class("shortcuts-groups")
        .children(
          SHORTCUTS.map((group) =>
            h.section
              .key(group.title)
              .children(
                h.h3(group.title),
                h.dl(
                  group.items.flatMap((item) => [
                    h.dt
                      .key(item.keys)
                      .children(
                        item.keys
                          .split(" ")
                          .flatMap((key, i) => [
                            ...(i === 0 ? [] : [" then "]),
                            h.kbd(key === "Escape" ? "Esc" : key),
                          ]),
                      ),
                    h.dd.key(`${item.keys}:label`).children(item.label),
                  ]),
                ),
              ),
          ),
        ),
    );
}
