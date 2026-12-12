// The route table. Git routes are matched before this table (see
// src/index.ts) because they share the "/<owner>/<repo>" shape.

import * as automerge from "./automerge";
import * as bisect from "./bisect";
import * as preview from "./preview";
import * as queue from "./queue";
import * as ci from "./ci";
import * as pullMirror from "./pullmirror";
import * as environments from "./environments";
import * as githubImport from "./githubimport";
import * as dependencyAlerts from "./dependencyalerts";
import * as orgTwoFactor from "./orgtwofactor";
import * as secretScanning from "./secretscanning";
import * as h from "./handlers";
import * as sitesearch from "./sitesearch";
import * as teams from "./teams";
import * as audit from "./audit";
import * as pulls from "./pulls";
import * as issues from "./issues";
import * as reviews from "./reviews";
import * as checks from "./checks";
import * as events from "./events";
import * as eventstream from "./eventstream";
import * as suggestions from "./suggestions";
import * as refs from "./refs";
import * as browse from "./browse";
import * as search from "./search";
import * as symbols from "./symbols";
import * as deployKeys from "./deploykeys";
import * as sites from "./sites";
import * as npm from "./npm";
import * as contents from "./contents";
import * as milestones from "./milestones";
import * as projects from "./projects";
import * as wiki from "./wiki";
import * as gists from "./gists";
import * as contributions from "./contributions";
import * as discussions from "./discussions";
import * as forks from "./forks";
import * as generate from "./generate";
import * as stars from "./stars";
import * as insights from "./insights";
import * as notifications from "./notifications";
import * as work from "./work";
import * as templates from "./templates";
import * as reactions from "./reactions";
import * as locks from "./locks";
import * as pins from "./pins";
import * as transfer from "./transfer";
import * as exploreApi from "./explore";
import * as hooks from "./hooks";
import * as releases from "./releases";
import * as forms from "./forms";
import * as oauth from "./oauth";
import * as oauthServer from "./oauthserver";
import * as replies from "./replies";
import * as sshkeys from "./sshkeys";
import * as session from "./session";
import * as passkeys from "./passkeys";
import * as totp from "./totp";
import * as searchindex from "./searchindex";
import * as invites from "./invites";
import * as email from "./email";
import * as admin from "./admin";
import * as agents from "./agents";
import * as backups from "./backups";
import * as branchRules from "./branchrules";
import * as llms from "./llms";
import { idempotent, IDEMPOTENT_ROUTES } from "./idempotency";
import * as openapi from "./openapi";
import { Router } from "./router";
import { ciDisabledError, ciEnabled } from "../ci/client";

export function buildRouter(): Router<h.ApiHandler> {
  return withCiGate(routeTable());
}

// The table is three chains: one chain of every route overflows
// prettier's stack (the first two are each half of it).
function routeTable(): Router<h.ApiHandler> {
  return repoRoutes(
    new Router<h.ApiHandler>()
      .add("GET", "/health", h.health)
      .add("GET", "/llms.txt", llms.llmsTxt)
      // The table's own description (src/api/openapi.ts), made once.
      .add(
        "GET",
        "/api/openapi.json",
        openapi.serveDescription(() => buildRouter().routes()),
      )
      .add("POST", "/login", session.login)
      .add("POST", "/logout", session.logout)
      .add("GET", "/login/oauth/github", oauth.startGithubLogin)
      .add("POST", "/login/oauth/github/link", oauth.startGithubLink)
      .add("POST", "/login/oauth/github/unlink", oauth.unlinkGithubForm)
      .add("GET", "/login/oauth/callback", oauth.githubCallback)
      .add("POST", "/login/passkey", passkeys.passkeyLogin)
      .add("POST", "/login/verify", passkeys.verifyLogin)
      // OAuth for the MCP server (src/api/oauthserver.ts).
      .add(
        "GET",
        "/.well-known/oauth-protected-resource",
        oauthServer.protectedResource,
      )
      .add(
        "GET",
        "/.well-known/oauth-protected-resource/mcp",
        oauthServer.protectedResource,
      )
      .add(
        "GET",
        "/.well-known/oauth-authorization-server",
        oauthServer.authorizationServer,
      )
      .add("POST", "/oauth/register", oauthServer.register)
      .add("GET", "/oauth/authorize", oauthServer.authorizePage)
      .add("POST", "/oauth/authorize", oauthServer.authorizeForm)
      .add("POST", "/oauth/token", oauthServer.token)
      .add("POST", "/oauth/revoke", oauthServer.revoke)
      .add("POST", "/join", invites.joinForm)
      .add("POST", "/join/github", invites.joinWithGithub)
      .add("POST", "/api/join/check", invites.checkInvite)
      .add("GET", "/api/invites", invites.listInvites)
      .add("GET", "/api/status", backups.getStatus)
      .add("GET", "/api/admin/backups", backups.adminBackups)
      .add("POST", "/api/admin/backups/drill", backups.runDrill)
      .add("POST", "/api/admin/backups/restore", backups.restoreSnapshot)
      .add("GET", "/api/admin/status", admin.adminStatus)
      .add("GET", "/api/admin/users", admin.adminUsers)
      .add("PATCH", "/api/admin/users/:login", admin.updateAdminUser)
      .add("POST", "/api/admin/users/:login/suspend", admin.suspendUser)
      .add("POST", "/api/admin/users/:login/restore", admin.restoreUser)
      .add("POST", "/api/admin/users/:login/rename", admin.renameUser)
      .add("GET", "/api/user/email", email.getEmail)
      .add("PUT", "/api/user/email", email.setEmail)
      .add("PATCH", "/api/user/email", email.setEmailNotify)
      .add("DELETE", "/api/user/email", email.deleteEmail)
      .add("POST", "/api/user/email/verify", email.verifyEmail)
      .add("POST", "/api/invites", invites.createInvite)
      .add("DELETE", "/api/invites/:id", invites.revokeInvite)
      .add("GET", "/api/auth/passkey-options", passkeys.signinOptions)
      .add("GET", "/api/auth/second-factor", totp.secondFactor)
      .add("GET", "/api/auth/providers", oauth.authProviders)
      .add("GET", "/api/session", session.sessionInfo)
      .add("GET", forms.NEW_TOKEN_PATH, forms.showNewToken)
      .add("GET", forms.RECOVERY_PATH, forms.showRecoveryCodes)
      .add("GET", "/admin/reserved-owners", h.reservedOwners)
      .add("POST", "/admin/users", h.createUser)
      .add("POST", "/admin/users/:login/tokens", h.issueUserToken)
      .add("POST", "/admin/search/reindex", searchindex.reindexRepo)
      .add("GET", "/admin/owners/:owner/repos", searchindex.ownerRepos)
      .add("GET", "/api/user", h.whoami)
      .add("GET", "/api/user/starred", stars.listStarred)
      .add("GET", "/api/user/notifications", notifications.listNotifications)
      .add("GET", "/api/user/work", work.listWork)
      .add("GET", "/api/events", eventstream.listAllEvents)
      .add("GET", "/api/events/stream", eventstream.streamAllEvents)
      .add("GET", "/api/explore", exploreApi.explore)
      .add("GET", "/api/featured", exploreApi.featured)
      .add("GET", "/api/search", sitesearch.search)
      .add(
        "PUT",
        "/api/user/notifications",
        notifications.markNotificationsRead,
      )
      .add("GET", "/api/user/tokens", h.listTokens)
      .add("POST", "/api/user/tokens", h.createToken)
      .add("DELETE", "/api/user/tokens/:id", h.deleteToken)
      .add("GET", "/api/user/oauth-grants", oauthServer.listGrants)
      .add("DELETE", "/api/user/oauth-grants/:id", oauthServer.revokeGrant)
      .add("GET", "/api/user/gists", gists.listMyGists)
      .add("GET", "/api/users/:login/gists", gists.listUserGists)
      .add(
        "GET",
        "/api/users/:login/contributions",
        contributions.listUserContributions,
      )
      .add("GET", "/api/users/:login/quotas", agents.getQuotas)
      .add("PATCH", "/api/users/:login/quotas", agents.setQuotas)
      .add("GET", "/api/users/:login/activity", agents.listActivity)
      .add("POST", "/api/gists", gists.createGist)
      .add("GET", "/api/gists/:login/:id", gists.getGist)
      .add("PATCH", "/api/gists/:login/:id", gists.updateGist)
      .add("DELETE", "/api/gists/:login/:id", gists.deleteGist)
      .add("GET", "/api/gists/:login/:id/raw/:file", gists.rawGistFile)
      .add("GET", "/api/user/replies", replies.listReplies)
      .add("POST", "/api/user/replies", replies.createReply)
      .add("PATCH", "/api/user/replies/:id", replies.updateReply)
      .add("DELETE", "/api/user/replies/:id", replies.deleteReply)
      .add("GET", "/api/user/keys", sshkeys.listSshKeys)
      .add("POST", "/api/user/keys", sshkeys.addSshKey)
      .add("DELETE", "/api/user/keys/:id", sshkeys.deleteSshKey)
      .add("GET", "/api/ssh-gateway/whoami", sshkeys.gatewayWhoami)
      .add("GET", "/api/user/passkeys", passkeys.listPasskeys)
      .add("GET", "/api/user/passkeys/options", passkeys.passkeyOptions)
      .add("POST", "/api/user/passkeys", passkeys.addPasskey)
      .add("DELETE", "/api/user/passkeys/:id", passkeys.deletePasskey)
      .add("PUT", "/api/user/two-factor", passkeys.setTwoFactor)
      .add("GET", "/api/user/two-factor", totp.getTwoFactor)
      .add("GET", "/api/user/totp/setup", totp.totpSetup)
      .add("POST", "/api/user/totp", totp.addTotp)
      .add("DELETE", "/api/user/totp", totp.deleteTotp)
      .add("POST", "/api/user/recovery-codes", totp.regenerateRecoveryCodes)
      .add("GET", "/api/user/github", oauth.getGithubLink)
      .add("DELETE", "/api/user/github", oauth.deleteGithubLink)
      .add("POST", "/api/orgs", h.createOrg)
      .add("GET", "/api/orgs/:org", h.getOrg)
      .add("GET", "/api/orgs/:org/members", h.listMembers)
      .add("GET", "/api/orgs/:org/audit", audit.listAudit)
      .add("PUT", "/api/orgs/:org/two-factor", orgTwoFactor.setOrgTwoFactor)
      .add("PUT", "/api/orgs/:org/members/:login", h.setMember)
      .add("DELETE", "/api/orgs/:org/members/:login", h.removeMember)
      .add("GET", "/api/orgs/:org/teams", teams.listTeams)
      .add("POST", "/api/orgs/:org/teams", teams.createTeam)
      .add("GET", "/api/orgs/:org/teams/:team", teams.getTeam)
      .add("PATCH", "/api/orgs/:org/teams/:team", teams.updateTeam)
      .add("DELETE", "/api/orgs/:org/teams/:team", teams.deleteTeam)
      .add(
        "PUT",
        "/api/orgs/:org/teams/:team/members/:login",
        teams.addTeamMember,
      )
      .add(
        "DELETE",
        "/api/orgs/:org/teams/:team/members/:login",
        teams.removeTeamMember,
      )
      .add("GET", "/api/owners/:owner/repos", h.listOwnerRepos)
      .add("POST", "/api/repos", h.createRepo)
      .add("POST", "/api/repos/import", h.importRepo)
      .add(
        "GET",
        "/api/repos/:owner/:name/import/github",
        githubImport.getGithubImport,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/import/github",
        githubImport.postGithubImport,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/import/github",
        githubImport.deleteGithubImport,
      )
      .add("GET", "/api/repos/:owner/:name", h.getRepo)
      .add("PATCH", "/api/repos/:owner/:name", h.updateRepo)
      .add("DELETE", "/api/repos/:owner/:name", h.deleteRepo)
      .add("PUT", "/api/repos/:owner/:name/archive", h.archiveRepo)
      .add("DELETE", "/api/repos/:owner/:name/archive", h.unarchiveRepo)
      .add("GET", "/api/repos/:owner/:name/forks", forks.listForks)
      .add("POST", "/api/repos/:owner/:name/rename", h.renameRepo)
      .add("POST", "/api/repos/:owner/:name/transfer", h.transferRepo)
      .add("POST", "/api/repos/:owner/:name/forks", h.forkRepo)
      .add("POST", "/api/repos/:owner/:name/generate", generate.generateRepo)
      .add("PUT", "/api/repos/:owner/:name/star", stars.starRepo)
      .add("DELETE", "/api/repos/:owner/:name/star", stars.unstarRepo)
      .add("GET", "/api/repos/:owner/:name/stargazers", stars.listStargazers)
      .add(
        "GET",
        "/api/repos/:owner/:name/contributors",
        insights.getContributors,
      )
      .add("GET", "/api/repos/:owner/:name/releases", releases.listReleases)
      .add("POST", "/api/repos/:owner/:name/releases", releases.createRelease)
      .add(
        "GET",
        "/api/repos/:owner/:name/releases/latest",
        releases.latestRelease,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/releases/:release",
        releases.getRelease,
      )
      .add(
        "PATCH",
        "/api/repos/:owner/:name/releases/:release",
        releases.updateRelease,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/releases/:release",
        releases.deleteRelease,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/releases/:release/assets/:asset",
        releases.downloadAsset,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/releases/:release/assets/:asset",
        releases.uploadAsset,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/releases/:release/assets/:asset",
        releases.deleteAsset,
      )
      .add("GET", "/api/repos/:owner/:name/hooks", hooks.listHooks)
      .add("POST", "/api/repos/:owner/:name/hooks", hooks.createHook)
      .add("PATCH", "/api/repos/:owner/:name/hooks/:hook", hooks.updateHook)
      .add("DELETE", "/api/repos/:owner/:name/hooks/:hook", hooks.deleteHook)
      .add(
        "GET",
        "/api/repos/:owner/:name/hooks/:hook/deliveries",
        hooks.listHookDeliveries,
      )
      .add("POST", "/api/repos/:owner/:name/hooks/:hook/pings", hooks.pingHook)
      .add(
        "GET",
        "/api/repos/:owner/:name/subscription",
        notifications.getSubscription,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/subscription",
        notifications.watchRepo,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/subscription",
        notifications.unwatchRepo,
      )
      .add("GET", "/api/repos/:owner/:name/branch-rules", h.getBranchRules)
      .add("PUT", "/api/repos/:owner/:name/branch-rules", h.setBranchRules)
      .add("GET", "/api/repos/:owner/:name/collaborators", h.listCollaborators)
      .add(
        "PUT",
        "/api/repos/:owner/:name/collaborators/:login",
        h.setCollaborator,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/collaborators/:login",
        h.removeCollaborator,
      )
      .add("GET", "/api/repos/:owner/:name/teams", teams.listRepoTeams)
      .add("PUT", "/api/repos/:owner/:name/teams/:team", teams.setRepoTeam)
      .add(
        "DELETE",
        "/api/repos/:owner/:name/teams/:team",
        teams.removeRepoTeam,
      )
      .add("GET", "/api/repos/:owner/:name/branches", refs.listBranches)
      .add("GET", "/api/repos/:owner/:name/branches/*branch", refs.getBranch)
      .add("PUT", "/api/repos/:owner/:name/branches/*branch", refs.createBranch)
      .add(
        "DELETE",
        "/api/repos/:owner/:name/branches/*branch",
        refs.deleteBranch,
      )
      .add("GET", "/api/repos/:owner/:name/tags", refs.listTags)
      .add("GET", "/api/repos/:owner/:name/tags/*tag", refs.getTag)
      .add("PUT", "/api/repos/:owner/:name/tags/*tag", refs.createTag)
      .add("DELETE", "/api/repos/:owner/:name/tags/*tag", refs.deleteTag),
  );
}

// From CI on.
function repoRoutes(router: Router<h.ApiHandler>): Router<h.ApiHandler> {
  return laterRoutes(
    router
      .add("GET", "/api/repos/:owner/:name/ci/runs", ci.listRuns)
      .add("POST", "/api/repos/:owner/:name/ci/runs", ci.startRunForRef)
      .add("GET", "/api/repos/:owner/:name/ci/inputs", ci.pipelineInputs)
      .add("GET", "/api/repos/:owner/:name/ci/bisects", bisect.listBisects)
      .add("POST", "/api/repos/:owner/:name/ci/bisects", bisect.startBisect)
      .add(
        "POST",
        "/api/repos/:owner/:name/ci/bisects/:id/stop",
        bisect.stopBisect,
      )
      .add("GET", "/api/repos/:owner/:name/ci/runs/:run", ci.getRun)
      .add("POST", "/api/repos/:owner/:name/ci/runs/:run/rerun", ci.rerun)
      .add("POST", "/api/repos/:owner/:name/ci/runs/:run/cancel", ci.cancelRun)
      .add(
        "POST",
        "/api/repos/:owner/:name/ci/runs/:run/release",
        ci.releaseRun,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/ci/runs/:run/steps/:step/log",
        ci.getStepLog,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/ci/runs/:run/steps/:step/output",
        ci.getStepOutput,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/ci/runs/:run/steps/:step/report",
        ci.getStepReport,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/environments",
        environments.listEnvironments,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/environments/:environment",
        environments.putEnvironment,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/environments/:environment",
        environments.deleteEnvironment,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/environments/:environment/secrets/:secret",
        environments.putEnvironmentSecret,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/environments/:environment/secrets/:secret",
        environments.deleteEnvironmentSecret,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/deployments",
        environments.listDeployments,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/deployments/:id/approve",
        environments.approveDeployment,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/deployments/:id/reject",
        environments.rejectDeployment,
      )
      .add("GET", "/api/repos/:owner/:name/ci/secrets", ci.listSecrets)
      .add("PUT", "/api/repos/:owner/:name/ci/secrets/:secret", ci.putSecret)
      .add(
        "DELETE",
        "/api/repos/:owner/:name/ci/secrets/:secret",
        ci.deleteSecret,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/secret-scanning",
        secretScanning.getSecretScanning,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/secret-scanning",
        secretScanning.setSecretScanning,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/secret-scanning/allowed",
        secretScanning.allowSecret,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/secret-scanning/allowed/:fingerprint",
        secretScanning.revokeSecret,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/dependency-alerts",
        dependencyAlerts.getDependencyAlerts,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/dependency-alerts/scan",
        dependencyAlerts.scanDependencyAlerts,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/dependency-alerts/dismiss",
        dependencyAlerts.dismissDependencyAlert,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/dependency-alerts/reopen",
        dependencyAlerts.reopenDependencyAlert,
      )
      // npm: the /-/ routes first, so a scope never reads them as a name.
      .add("GET", "/api/npm/-/ping", npm.ping)
      .add("GET", "/api/npm/-/whoami", npm.whoami)
      .add("GET", "/api/npm/-/package/:package/dist-tags", npm.distTags)
      .add("PUT", "/api/npm/-/package/:package/dist-tags/:tag", npm.setDistTag)
      .add(
        "DELETE",
        "/api/npm/-/package/:package/dist-tags/:tag",
        npm.setDistTag,
      )
      .add("GET", "/api/npm/:scope/:name/-/:file", npm.tarball)
      .add("GET", "/api/npm/:scope/:name", npm.packument)
      .add("GET", "/api/npm/:package", npm.packument)
      .add("PUT", "/api/npm/:scope/:name", npm.publish)
      .add("PUT", "/api/npm/:package", npm.publish)
      .add("GET", "/api/repos/:owner/:name/packages", npm.repoPackages)
      .add("GET", "/api/repos/:owner/:name/site", sites.getSite)
      .add("PUT", "/api/repos/:owner/:name/site", sites.setSite)
      .add("DELETE", "/api/repos/:owner/:name/site", sites.deleteSite)
      .add("GET", "/api/repos/:owner/:name/keys", deployKeys.listDeployKeys)
      .add("POST", "/api/repos/:owner/:name/keys", deployKeys.addDeployKey)
      .add(
        "DELETE",
        "/api/repos/:owner/:name/keys/:id",
        deployKeys.deleteDeployKey,
      )
      .add("GET", "/api/repos/:owner/:name/mirror", ci.getMirror)
      .add("PUT", "/api/repos/:owner/:name/mirror", ci.putMirror)
      .add("DELETE", "/api/repos/:owner/:name/mirror", ci.deleteMirror)
      .add(
        "GET",
        "/api/repos/:owner/:name/pull-mirror",
        pullMirror.getPullMirror,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/pull-mirror",
        pullMirror.putPullMirror,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/pull-mirror",
        pullMirror.deletePullMirror,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/pull-mirror/sync",
        pullMirror.syncPullMirror,
      )
      .add("GET", "/api/repos/:owner/:name/issues", issues.listIssues)
      .add("POST", "/api/repos/:owner/:name/issues", issues.createIssue)
      .add("GET", "/api/repos/:owner/:name/issues/:number", issues.getIssue)
      .add("GET", "/:owner/:name/number/:number", issues.numberPage)
      .add(
        "PATCH",
        "/api/repos/:owner/:name/issues/:number",
        issues.updateIssue,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/issues/:number/comments",
        issues.listComments,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/issues/:number/comments",
        issues.addComment,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/issues/:number/comments/:comment",
        issues.getComment,
      )
      .add(
        "PATCH",
        "/api/repos/:owner/:name/issues/:number/comments/:comment",
        issues.updateComment,
      )
      .add("GET", "/api/repos/:owner/:name/projects", projects.listProjects)
      .add("POST", "/api/repos/:owner/:name/projects", projects.createProject)
      .add("GET", "/api/repos/:owner/:name/projects/:id", projects.getProject)
      .add(
        "PATCH",
        "/api/repos/:owner/:name/projects/:id",
        projects.updateProject,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/projects/:id",
        projects.deleteProject,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/projects/:id/columns",
        projects.addColumn,
      )
      .add(
        "PATCH",
        "/api/repos/:owner/:name/projects/:id/columns/:column",
        projects.updateColumn,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/projects/:id/columns/:column",
        projects.deleteColumn,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/projects/:id/cards",
        projects.addCard,
      )
      .add(
        "PATCH",
        "/api/repos/:owner/:name/projects/:id/cards/:card",
        projects.updateCard,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/projects/:id/cards/:card",
        projects.deleteCard,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/milestones",
        milestones.listMilestones,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/milestones",
        milestones.createMilestone,
      )
      .add(
        "PATCH",
        "/api/repos/:owner/:name/milestones/:id",
        milestones.updateMilestone,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/milestones/:id",
        milestones.deleteMilestone,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/discussions",
        discussions.listDiscussions,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/discussions",
        discussions.createDiscussion,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/discussions/:number",
        discussions.getDiscussion,
      )
      .add(
        "PATCH",
        "/api/repos/:owner/:name/discussions/:number",
        discussions.updateDiscussion,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/discussions/:number/comments",
        discussions.listDiscussionComments,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/discussions/:number/comments",
        discussions.addDiscussionComment,
      )
      .add(
        "PATCH",
        "/api/repos/:owner/:name/discussions/:number/comments/:comment",
        discussions.editDiscussionComment,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/discussions/:number/comments/:comment",
        discussions.deleteDiscussionComment,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/discussions/:number/answer",
        discussions.markAnswer,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/discussions/:number/answer",
        discussions.unmarkAnswer,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/discussions/:number/upvote",
        discussions.addUpvote,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/discussions/:number/upvote",
        discussions.removeUpvote,
      )
      .add("GET", "/api/repos/:owner/:name/wiki", wiki.listWikiPages)
      .add("POST", "/api/repos/:owner/:name/wiki", wiki.createWikiPage)
      .add("GET", "/api/repos/:owner/:name/wiki/:page", wiki.getWikiPage)
      .add("PUT", "/api/repos/:owner/:name/wiki/:page", wiki.updateWikiPage)
      .add("DELETE", "/api/repos/:owner/:name/wiki/:page", wiki.deleteWikiPage)
      .add(
        "GET",
        "/api/repos/:owner/:name/wiki/:page/history",
        wiki.getWikiHistory,
      )
      .add("GET", "/api/repos/:owner/:name/labels", issues.listLabels)
      .add("GET", "/api/repos/:owner/:name/templates", templates.getTemplates)
      .add("PUT", "/api/repos/:owner/:name/issues/:number/pin", pins.pinIssue)
      .add(
        "DELETE",
        "/api/repos/:owner/:name/issues/:number/pin",
        pins.unpinIssue,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/pinned-issues",
        pins.listPinnedIssues,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/issues/:number/transfer",
        transfer.transferIssue,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/issues/:number/lock",
        locks.lockIssue,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/issues/:number/lock",
        locks.unlockIssue,
      )
      .add("PUT", "/api/repos/:owner/:name/pulls/:number/lock", locks.lockPull)
      .add(
        "DELETE",
        "/api/repos/:owner/:name/pulls/:number/lock",
        locks.unlockPull,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/issues/:number/reactions/:reaction",
        reactions.reactToIssue,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/issues/:number/reactions/:reaction",
        reactions.unreactToIssue,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/issues/:number/comments/:comment/reactions/:reaction",
        reactions.reactToComment,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/issues/:number/comments/:comment/reactions/:reaction",
        reactions.unreactToComment,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/pulls/:number/reactions/:reaction",
        reactions.reactToPull,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/pulls/:number/reactions/:reaction",
        reactions.unreactToPull,
      )
      .add("POST", "/api/repos/:owner/:name/labels", issues.createLabel)
      .add("PATCH", "/api/repos/:owner/:name/labels/:label", issues.updateLabel)
      .add(
        "DELETE",
        "/api/repos/:owner/:name/labels/:label",
        issues.deleteLabel,
      )
      .add("GET", "/api/repos/:owner/:name/pulls", pulls.listPulls)
      .add("POST", "/api/repos/:owner/:name/pulls", pulls.createPull)
      .add("GET", "/api/repos/:owner/:name/pulls/:number", pulls.getPull)
      .add("PATCH", "/api/repos/:owner/:name/pulls/:number", pulls.updatePull)
      .add(
        "GET",
        "/api/repos/:owner/:name/pulls/:number/commits",
        pulls.listPullCommits,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/pulls/:number/files",
        pulls.listPullFiles,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/pulls/:number/merge",
        pulls.mergePull,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/pulls/:number/preview",
        preview.startPreview,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/pulls/:number/update-branch",
        pulls.updateBranch,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/pulls/:number/timeline",
        pulls.getPullTimeline,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/issues/:number/timeline",
        issues.getIssueTimeline,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/pulls/:number/auto-merge",
        automerge.enableAutoMerge,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/pulls/:number/auto-merge",
        automerge.disableAutoMerge,
      )
      .add("GET", "/api/repos/:owner/:name/merge-queue", queue.getMergeQueue)
      .add("GET", "/api/repos/:owner/:name/events", events.listEvents)
      .add(
        "GET",
        "/api/repos/:owner/:name/events/stream",
        eventstream.streamRepoEvents,
      )
      .add("GET", "/api/repos/:owner/:name/commits/:sha", pulls.getCommit)
      .add("GET", "/api/repos/:owner/:name/compare", pulls.compareRefs)
      .add(
        "GET",
        "/api/repos/:owner/:name/commits/:sha/checks",
        checks.listChecks,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/commits/:sha/checks/:checkName",
        checks.putCheck,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/commits/:sha/checks/:checkOwner/:checkName",
        checks.getCheck,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/pulls/:number/reviews",
        reviews.listReviews,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/pulls/:number/reviews",
        reviews.createReview,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/pulls/:number/reviews/:review/dismiss",
        reviews.dismissReview,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/pulls/:number/suggestions",
        suggestions.applySuggestions,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/pulls/:number/threads",
        reviews.listThreads,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/pulls/:number/threads",
        reviews.createThread,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/pulls/:number/threads/:thread",
        reviews.getThread,
      )
      .add(
        "PATCH",
        "/api/repos/:owner/:name/pulls/:number/threads/:thread",
        reviews.updateThread,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/pulls/:number/threads/:thread/comments",
        reviews.addComment,
      )
      .add(
        "GET",
        "/api/repos/:owner/:name/pulls/:number/threads/:thread/comments/:comment",
        reviews.getComment,
      )
      .add(
        "PATCH",
        "/api/repos/:owner/:name/pulls/:number/threads/:thread/comments/:comment",
        reviews.updateComment,
      )
      .add("GET", "/api/repos/:owner/:name/pushes", h.listPushes)
      .add("GET", "/api/repos/:owner/:name/tree", browse.getTree)
      .add("GET", "/api/repos/:owner/:name/blob", browse.getBlob)
      .add("GET", "/api/repos/:owner/:name/blame", browse.getBlame)
      .add("GET", "/api/repos/:owner/:name/search", search.search)
      .add("GET", "/api/repos/:owner/:name/symbols", symbols.symbols)
      .add("GET", "/api/repos/:owner/:name/commits", h.listCommits)
      .add("GET", "/api/repos/:owner/:name/contents/*path", h.getContents)
      .add("GET", "/api/repos/:owner/:name/agents-md", h.getAgentsMd)
      .add("GET", "/api/repos/:owner/:name/blobs/:oid", h.getBlob)
      .add(
        "PUT",
        "/api/repos/:owner/:name/contents/*path",
        contents.putContents,
      )
      .add("POST", "/api/repos/:owner/:name/upload", contents.uploadFiles)
      .add("POST", "/api/repos/:owner/:name/commits", contents.commitFiles)
      .add(
        "DELETE",
        "/api/repos/:owner/:name/contents/*path",
        contents.deleteContents,
      ),
  );
}

// Routes added since the split, kept apart so neither chain above grows
// back past what prettier formats. Matched after every route above.
function laterRoutes(router: Router<h.ApiHandler>): Router<h.ApiHandler> {
  return (
    router
      .add(
        "GET",
        "/api/repos/:owner/:name/ci/runs/:run/failures",
        ci.getRunFailures,
      )
      .add(
        "POST",
        "/api/repos/:owner/:name/releases/:release/assets",
        releases.postAsset,
      )
      .add(
        "PUT",
        "/api/repos/:owner/:name/branch-rules/*pattern",
        branchRules.putBranchRule,
      )
      .add(
        "DELETE",
        "/api/repos/:owner/:name/branch-rules/*pattern",
        branchRules.deleteBranchRule,
      )
      // Last: the routes that take an Idempotency-Key (src/api/idempotency.ts).
      .wrap(IDEMPOTENT_ROUTES, idempotent)
  );
}

// Web UI forms (src/api/forms.ts): POSTs beside the pages. A table of
// their own, consulted only for a POST no API route matched, so their
// broad patterns neither shadow an API route nor turn another path's 404
// into a method mismatch.
export function buildFormRouter(): Router<h.ApiHandler> {
  return withCiGate(formTable());
}

function formTable(): Router<h.ApiHandler> {
  return new Router<h.ApiHandler>()
    .add("POST", "/new", forms.createRepo)
    .add("POST", "/new/import", forms.importRepo)
    .add("POST", "/settings/tokens", forms.createToken)
    .add("POST", "/settings/notifications/read", forms.markNotificationsRead)
    .add("POST", "/settings/tokens/:token/revoke", forms.revokeToken)
    .add("POST", "/settings/apps/:grant/revoke", forms.revokeApp)
    .add("POST", "/settings/invitations", forms.createInvite)
    .add("POST", "/settings/admin/users/:login/site-admin", forms.setSiteAdmin)
    .add("POST", "/settings/agents/:login/quotas", forms.setAgentQuotas)
    .add("POST", "/settings/admin/users/:login/suspend", forms.suspendUser)
    .add("POST", "/settings/admin/users/:login/restore", forms.restoreUser)
    .add("POST", "/settings/email", forms.setEmail)
    .add("POST", "/settings/email/verify", forms.verifyEmail)
    .add("POST", "/settings/email/notify", forms.setEmailNotify)
    .add("POST", "/settings/email/delete", forms.deleteEmail)
    .add("POST", "/settings/invitations/:token/revoke", forms.revokeInvite)
    .add("POST", "/settings/keys", forms.addSshKey)
    .add("POST", "/settings/keys/:key/delete", forms.deleteSshKey)
    .add("POST", "/settings/passkeys", forms.addPasskey)
    .add("POST", "/settings/passkeys/:passkey/delete", forms.deletePasskey)
    .add("POST", "/settings/two-factor", forms.setTwoFactor)
    .add("POST", "/settings/totp", forms.addTotp)
    .add("POST", "/settings/totp/delete", forms.deleteTotp)
    .add("POST", forms.RECOVERY_PATH, forms.regenerateRecoveryCodes)
    .add("POST", "/gists", forms.createGist)
    .add("POST", "/gists/:login/:gist", forms.saveGist)
    .add("POST", "/gists/:login/:gist/delete", forms.deleteGist)
    .add("POST", "/settings/replies", forms.createReply)
    .add("POST", "/settings/replies/:reply", forms.updateReply)
    .add("POST", "/settings/replies/:reply/delete", forms.deleteReply)
    .add("POST", "/:owner/:name/issues", forms.createIssue)
    .add("POST", "/:owner/:name/issues/:number/comments", forms.addIssueComment)
    .add("POST", "/:owner/:name/issues/:number/reactions", forms.reactToIssue)
    .add("POST", "/:owner/:name/issues/:number/lock", forms.lockIssue)
    .add("POST", "/:owner/:name/issues/:number/pin", forms.pinIssue)
    .add("POST", "/:owner/:name/issues/:number/transfer", forms.transferIssue)
    .add("POST", "/:owner/:name/pulls/:number/lock", forms.lockPull)
    .add("POST", "/:owner/:name/pulls/:number/reactions", forms.reactToPull)
    .add("POST", "/:owner/:name/issues/:number/state", forms.setIssueState)
    .add("POST", "/:owner/:name/issues/:number/edit", forms.editIssue)
    .add(
      "POST",
      "/:owner/:name/issues/:number/comments/:comment/edit",
      forms.editIssueComment,
    )
    .add("POST", "/:owner/:name/pulls/:number/edit", forms.editPull)
    .add("POST", "/:owner/:name/issues/:number/labels", forms.setIssueLabels)
    .add("POST", "/:owner/:name/labels", forms.createLabel)
    .add("POST", "/:owner/:name/security/allow", forms.allowSecret)
    .add("POST", "/:owner/:name/security/revoke", forms.revokeSecret)
    .add("POST", "/:owner/:name/security/scanning", forms.setSecretScanning)
    .add(
      "POST",
      "/:owner/:name/security/dependencies/scan",
      forms.scanDependencies,
    )
    .add(
      "POST",
      "/:owner/:name/security/dependencies/dismiss",
      forms.dismissDependencyAlert,
    )
    .add(
      "POST",
      "/:owner/:name/security/dependencies/reopen",
      forms.reopenDependencyAlert,
    )
    .add("POST", "/:owner/:name/labels/edit", forms.updateLabel)
    .add("POST", "/:owner/:name/labels/delete", forms.deleteLabel)
    .add("POST", "/:owner/:name/settings", forms.updateRepo)
    .add("POST", "/:owner/:name/collaborators", forms.setCollaborator)
    .add(
      "POST",
      "/:owner/:name/collaborators/:login/remove",
      forms.removeCollaborator,
    )
    .add("POST", "/:owner/:name/branch-rules", forms.setBranchRules)
    .add("POST", "/:owner/:name/files", forms.writeFile)
    .add("POST", "/:owner/:name/upload", forms.uploadFiles)
    .add("POST", "/:owner/:name/workspace", forms.commitWorkspace)
    .add("POST", "/:owner/:name/files/delete", forms.deleteFile)
    .add("POST", "/:owner/:name/fork", forms.forkRepo)
    .add("POST", "/:owner/:name/generate", forms.generateRepo)
    .add("POST", "/:owner/:name/discussions", forms.createDiscussion)
    .add("POST", "/:owner/:name/discussions/:number/edit", forms.editDiscussion)
    .add(
      "POST",
      "/:owner/:name/discussions/:number/state",
      forms.discussionState,
    )
    .add("POST", "/:owner/:name/discussions/:number/lock", forms.lockDiscussion)
    .add(
      "POST",
      "/:owner/:name/discussions/:number/comments",
      forms.addDiscussionComment,
    )
    .add(
      "POST",
      "/:owner/:name/discussions/:number/comments/:comment",
      forms.editDiscussionComment,
    )
    .add(
      "POST",
      "/:owner/:name/discussions/:number/comments/:comment/delete",
      forms.deleteDiscussionComment,
    )
    .add(
      "POST",
      "/:owner/:name/discussions/:number/answer",
      forms.discussionAnswer,
    )
    .add(
      "POST",
      "/:owner/:name/discussions/:number/upvote",
      forms.discussionUpvote,
    )
    .add("POST", "/:owner/:name/wiki", forms.createWikiPage)
    .add("POST", "/:owner/:name/wiki/:page", forms.saveWikiPage)
    .add("POST", "/:owner/:name/wiki/:page/delete", forms.deleteWikiPage)
    .add("POST", "/:owner/:name/projects", forms.createProject)
    .add("POST", "/:owner/:name/projects/:project/edit", forms.updateProject)
    .add("POST", "/:owner/:name/projects/:project/state", forms.setProjectState)
    .add("POST", "/:owner/:name/projects/:project/delete", forms.deleteProject)
    .add(
      "POST",
      "/:owner/:name/projects/:project/columns",
      forms.addProjectColumn,
    )
    .add(
      "POST",
      "/:owner/:name/projects/:project/columns/edit",
      forms.updateProjectColumn,
    )
    .add(
      "POST",
      "/:owner/:name/projects/:project/columns/delete",
      forms.deleteProjectColumn,
    )
    .add("POST", "/:owner/:name/projects/:project/cards", forms.addProjectCard)
    .add(
      "POST",
      "/:owner/:name/projects/:project/cards/move",
      forms.moveProjectCard,
    )
    .add(
      "POST",
      "/:owner/:name/projects/:project/cards/edit",
      forms.editProjectCard,
    )
    .add(
      "POST",
      "/:owner/:name/projects/:project/cards/delete",
      forms.deleteProjectCard,
    )
    .add("POST", "/:owner/:name/milestones", forms.createMilestone)
    .add("POST", "/:owner/:name/milestones/edit", forms.updateMilestone)
    .add("POST", "/:owner/:name/milestones/state", forms.setMilestoneState)
    .add("POST", "/:owner/:name/milestones/delete", forms.deleteMilestone)
    .add("POST", "/:owner/:name/star", forms.starRepo)
    .add("POST", "/:owner/:name/unstar", forms.unstarRepo)
    .add("POST", "/:owner/:name/watch", forms.watchRepo)
    .add("POST", "/:owner/:name/unwatch", forms.unwatchRepo)
    .add("POST", "/:owner/:name/branch-rules/rule", forms.saveBranchRule)
    .add("POST", "/:owner/:name/branch-rules/remove", forms.removeBranchRule)
    .add("POST", "/:owner/:name/secrets", forms.setSecret)
    .add("POST", "/:owner/:name/hooks", forms.createHook)
    .add("POST", "/:owner/:name/releases", forms.createRelease)
    .add("POST", "/:owner/:name/releases/:release/edit", forms.updateRelease)
    .add("POST", "/:owner/:name/releases/:release/delete", forms.deleteRelease)
    .add(
      "POST",
      "/:owner/:name/releases/:release/assets",
      forms.uploadReleaseAsset,
    )
    .add(
      "POST",
      "/:owner/:name/releases/:release/assets/:asset/delete",
      forms.deleteReleaseAsset,
    )
    .add("POST", "/:owner/:name/hooks/:hook/ping", forms.pingHook)
    .add("POST", "/:owner/:name/hooks/:hook/enable", forms.enableHook)
    .add("POST", "/:owner/:name/hooks/:hook/disable", forms.disableHook)
    .add("POST", "/:owner/:name/hooks/:hook/delete", forms.deleteHook)
    .add("POST", "/:owner/:name/secrets/:secret/delete", forms.deleteSecret)
    .add("POST", "/:owner/:name/site", forms.setSite)
    .add("POST", "/:owner/:name/site/remove", forms.deleteSite)
    .add("POST", "/:owner/:name/keys", forms.addDeployKey)
    .add("POST", "/:owner/:name/keys/:key/delete", forms.deleteDeployKey)
    .add("POST", "/:owner/:name/teams", forms.setRepoTeam)
    .add("POST", "/:owner/:name/teams/:team/remove", forms.removeRepoTeam)
    .add("POST", "/:owner/:name/mirror", forms.setMirror)
    .add("POST", "/:owner/:name/mirror/remove", forms.removeMirror)
    .add("POST", "/:owner/:name/ci", forms.startRun)
    .add("POST", "/:owner/:name/ci/bisects", forms.startBisect)
    .add("POST", "/:owner/:name/ci/bisects/:id/stop", forms.stopBisect)
    .add("POST", "/:owner/:name/environments", forms.setEnvironment)
    .add(
      "POST",
      "/:owner/:name/environments/:environment/delete",
      forms.deleteEnvironment,
    )
    .add(
      "POST",
      "/:owner/:name/environments/:environment/secrets",
      forms.setEnvironmentSecret,
    )
    .add(
      "POST",
      "/:owner/:name/environments/:environment/secrets/:secret/delete",
      forms.deleteEnvironmentSecret,
    )
    .add(
      "POST",
      "/:owner/:name/deployments/:deployment/approve",
      forms.approveDeployment,
    )
    .add(
      "POST",
      "/:owner/:name/deployments/:deployment/reject",
      forms.rejectDeployment,
    )
    .add("POST", "/:owner/:name/ci/:run/rerun", forms.rerunRun)
    .add("POST", "/:owner/:name/ci/:run/cancel", forms.cancelRun)
    .add("POST", "/:owner/:name/ci/:run/release", forms.releaseRun)
    .add("POST", "/:owner/:name/branches", forms.createBranch)
    .add("POST", "/:owner/:name/branches/delete", forms.deleteBranch)
    .add("POST", "/:owner/:name/tags", forms.createTag)
    .add("POST", "/:owner/:name/tags/delete", forms.deleteTag)
    .add("POST", "/:owner/:name/delete", forms.deleteRepo)
    .add("POST", "/:owner/:name/settings/import", forms.startGithubImport)
    .add("POST", "/:owner/:name/settings/import/stop", forms.stopGithubImport)
    .add("POST", "/:owner/:name/settings/archive", forms.archiveRepo)
    .add("POST", "/:owner/:name/settings/unarchive", forms.unarchiveRepo)
    .add("POST", "/:owner/:name/rename", forms.renameRepo)
    .add("POST", "/:owner/:name/transfer", forms.transferRepo)
    .add("POST", "/settings/orgs", forms.createOrg)
    .add("POST", "/settings/orgs/:org/members", forms.setOrgMember)
    .add("POST", "/settings/orgs/:org/two-factor", forms.setOrgTwoFactor)
    .add("POST", "/settings/orgs/:org/teams", forms.createTeam)
    .add("POST", "/settings/orgs/:org/teams/:team", forms.updateTeam)
    .add("POST", "/settings/orgs/:org/teams/:team/delete", forms.deleteTeam)
    .add("POST", "/settings/orgs/:org/teams/:team/members", forms.addTeamMember)
    .add(
      "POST",
      "/settings/orgs/:org/teams/:team/members/:login/remove",
      forms.removeTeamMember,
    )
    .add(
      "POST",
      "/settings/orgs/:org/members/:login/remove",
      forms.removeOrgMember,
    )
    .add("POST", "/:owner/:name/pulls", forms.createPull)
    .add("POST", "/:owner/:name/pulls/:number/reviews", forms.reviewPull)
    .add("POST", "/:owner/:name/pulls/:number/threads", forms.createThread)
    .add(
      "POST",
      "/:owner/:name/pulls/:number/suggestions",
      forms.applySuggestions,
    )
    .add(
      "POST",
      "/:owner/:name/pulls/:number/reviews/:review/dismiss",
      forms.dismissReview,
    )
    .add("POST", "/:owner/:name/pulls/:number/merge", forms.mergePull)
    .add(
      "POST",
      "/:owner/:name/pulls/:number/update-branch",
      forms.updateBranch,
    )
    .add("POST", "/:owner/:name/pulls/:number/preview", forms.startPreview)
    .add(
      "POST",
      "/:owner/:name/pulls/:number/auto-merge",
      forms.enableAutoMerge,
    )
    .add(
      "POST",
      "/:owner/:name/pulls/:number/auto-merge/disable",
      forms.disableAutoMerge,
    )
    .add("POST", "/:owner/:name/pulls/:number/state", forms.setPullState)
    .add(
      "POST",
      "/:owner/:name/pulls/:number/reviewers",
      forms.setPullReviewers,
    )
    .add("POST", "/:owner/:name/pulls/:number/draft", forms.setPullDraft)
    .add(
      "POST",
      "/:owner/:name/pulls/:number/threads/:thread/comments",
      forms.replyToThread,
    )
    .add(
      "POST",
      "/:owner/:name/pulls/:number/threads/:thread/resolve",
      forms.resolveThread,
    )
    .add(
      "POST",
      "/:owner/:name/pulls/:number/threads/:thread/edit",
      forms.editThread,
    )
    .add(
      "POST",
      "/:owner/:name/pulls/:number/threads/:thread/comments/:comment/edit",
      forms.editThreadReply,
    );
}

// The routes that need ore-ci (docs/how-it-works.md, "CI"): runs,
// bisects, CI secrets, environments and deployments, and setting a push
// or pull mirror or syncing one (mirrors run in CI). On an install
// without ore-ci each answers ci_disabled before anything else, whoever
// asks; reading or removing a mirror still works.
const CI_SEGMENTS: ReadonlySet<string> = new Set([
  "ci",
  "environments",
  "deployments",
  "secrets",
]);
const MIRROR_SEGMENTS: ReadonlySet<string> = new Set(["mirror", "pull-mirror"]);

export function needsCi(method: string, pattern: string): boolean {
  const segments = pattern.split("/");
  if (segments.some((segment) => CI_SEGMENTS.has(segment))) return true;
  const mirror = segments.findIndex((segment) => MIRROR_SEGMENTS.has(segment));
  if (mirror === -1) return false;
  const rest = segments.slice(mirror + 1);
  return (
    method === "PUT" ||
    (method === "POST" && (rest.length === 0 || rest[0] === "sync"))
  );
}

function withCiGate(router: Router<h.ApiHandler>): Router<h.ApiHandler> {
  const keys = router
    .routes()
    .filter((route) => needsCi(route.method, route.pattern))
    .map((route) => `${route.method} ${route.pattern}`);
  return router.wrap(keys, (handler): h.ApiHandler => async (context) => {
    if (!ciEnabled(context.env)) throw ciDisabledError();
    return handler(context);
  });
}
