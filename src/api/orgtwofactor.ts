// An organisation's two-factor rule (docs/how-it-works.md, "Organisations"):
//
//   PUT /api/orgs/:org/two-factor   { required: boolean }   org admins
//
// While it is on, a member or outside collaborator whose sign-ins take no
// second factor keeps their membership and grants but gets nothing from
// them: the organisation's private repositories, teams, audit log and
// settings answer as to anyone else (catalog.twoFactorBlocks). API tokens
// and git keep working for those who have it on, as two-factor sign-in
// itself leaves them alone. Turning it on takes an admin who has it on,
// so the rule never starts by locking out the one who set it.

import { twoFactorOn } from "../catalog/model";
import { HttpError } from "../errors";
import { json, readJson } from "../http";
import { recordAudit } from "./audit";
import { param, requireOrgAdmin, type ApiHandler } from "./handlers";

export const setOrgTwoFactor: ApiHandler = async (context) => {
  const org = param(context, "org");
  const principal = await requireOrgAdmin(context, org);
  const body = await readJson<{ required?: unknown }>(context.request);
  if (typeof body.required !== "boolean")
    throw new HttpError("unprocessable", "required must be true or false");
  const before = await context.catalog.getOrg(org);
  if (before === null)
    throw new HttpError("not_found", "organisation not found");
  if ((before.twoFactorRequired !== undefined) === body.required)
    return json({ required: body.required });
  if (
    body.required &&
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
  await context.catalog.setOrgTwoFactor(
    org,
    body.required ? { by, at: new Date().toISOString() } : null,
  );
  context.logger.info(
    body.required ? "org.two_factor_required" : "org.two_factor_optional",
    { org, by },
  );
  await recordAudit(
    context,
    org,
    by,
    body.required ? "org.two_factor_required" : "org.two_factor_optional",
    org,
  );
  return json({ required: body.required });
};
