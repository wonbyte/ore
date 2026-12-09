// An organisation's two-factor rule (docs/how-it-works.md, "Organisations"):
//
//   PUT /api/orgs/:org/two-factor   { required: boolean }   org admins
//
// While it is on, a member or outside collaborator whose sign-ins take no
// second factor keeps their membership and grants but gets nothing from
// them: the organisation's repositories, teams, audit log and settings
// answer as to anyone else (catalog.twoFactorBlocks). Agents answer to
// their owner's two-factor. Turning it on takes an admin who has it on,
// so the rule never starts by locking out the one who set it; lifting it
// takes any admin, even one it holds back, so an organisation whose
// admins all lost their factors is never stuck.

import { twoFactorOn } from "../catalog/model";
import { HttpError } from "../errors";
import { json, readJson } from "../http";
import { recordAudit } from "./audit";
import {
  param,
  requireAdminScope,
  requirePrincipal,
  type ApiHandler,
} from "./handlers";

export const setOrgTwoFactor: ApiHandler = async (context) => {
  const org = param(context, "org");
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "manage organisations");
  if ((await context.catalog.getOrg(org)) === null)
    throw new HttpError("not_found", "organisation not found");
  // The membership itself, which the rule never takes away.
  if (
    !principal.user.siteAdmin &&
    (await context.catalog.getMembership(org, principal.user.login)) !== "admin"
  )
    throw new HttpError("forbidden", "organisation admin required");
  const body: unknown = await readJson(context.request);
  const required =
    typeof body === "object" && body !== null && "required" in body
      ? body.required
      : undefined;
  if (typeof required !== "boolean")
    throw new HttpError("unprocessable", "required must be true or false");
  if (
    required &&
    !twoFactorOn(
      await context.catalog.getPasskeys(principal.user.login),
      principal.user,
    )
  )
    throw new HttpError(
      "unprocessable",
      "turn on two-factor sign-in for your own account first",
    );
  const by = principal.user.login;
  const changed = await context.catalog.setOrgTwoFactor(
    org,
    required ? { by, at: new Date().toISOString() } : null,
  );
  if (changed) {
    context.logger.info(
      required ? "org.two_factor_required" : "org.two_factor_optional",
      { org, by },
    );
    await recordAudit(
      context,
      org,
      by,
      required ? "org.two_factor_required" : "org.two_factor_optional",
      org,
    );
  }
  return json({ required });
};
