// One branch rule at a time: add a rule, replace the one with its
// pattern, or remove it, leaving the others and the tag rules as they
// are. The settings page's rule form (src/api/forms.ts saveBranchRule,
// removeBranchRule) and the JSON routes below share changeBranchRule, so
// both make the same checks and the same write: the whole rules through
// setBranchRules, conditional on the rules the change was made from.

import { HttpError } from "../errors";
import { noContent, readJson } from "../http";
import { rulesDigest } from "../ui/digest";
import {
  getBranchRules,
  loadRepo,
  param,
  setBranchRules,
  type ApiContext,
  type ApiHandler,
} from "./handlers";

export interface RuleChange {
  // The digest (rulesDigest) of the rules the change was made from; when
  // absent, the rules as read here, so a change made meanwhile is still
  // refused rather than overwritten.
  readonly shown?: unknown;
  readonly pattern?: unknown;
  // The rule to put in place of the one with its pattern (added at the
  // end when there is none); absent to remove that rule.
  readonly rule?: Record<string, unknown>;
}

// Reads the rules, refuses if they are not the ones `shown` names, then
// puts them back with one branch rule changed. Removing a rule that is
// not there answers 204: already gone is what was asked.
export async function changeBranchRule(
  context: ApiContext,
  change: RuleChange,
): Promise<Response> {
  // Admins only, before anything is said about the rules. The write goes
  // as this caller, whose token was held to this route's table entry.
  const { principal } = await loadRepo(context, "admin");
  if (change.shown !== undefined && typeof change.shown !== "string")
    throw new HttpError("unprocessable", "shown must be a string");
  const current = (await (await getBranchRules(context)).json()) as {
    rules: { pattern: string }[];
    tagRules?: unknown[];
  };
  const shown = change.shown ?? rulesDigest(current);
  if (shown !== rulesDigest(current))
    throw new HttpError(
      "conflict",
      "the rules were changed meanwhile",
      {},
      undefined,
      "rules_changed",
    );
  const pattern = change.rule?.["pattern"] ?? change.pattern;
  const at = current.rules.findIndex((rule) => rule.pattern === pattern);
  const rules: unknown[] = [...current.rules];
  if (change.rule === undefined) {
    if (at < 0) return noContent();
    rules.splice(at, 1);
  } else if (at < 0) rules.push(change.rule);
  else rules[at] = change.rule;
  return setBranchRules({
    ...context,
    ...(principal === null ? {} : { principal }),
    request: new Request(context.url.toString(), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      // The digest again, for the write to check atomically: another
      // change between this read and that write is refused too.
      body: JSON.stringify({
        shown,
        rules,
        ...(current.tagRules !== undefined
          ? { tagRules: current.tagRules }
          : {}),
      }),
    }),
  });
}

// PUT /api/repos/:owner/:name/branch-rules/<pattern>: the rule for that
// pattern, as one entry of PUT .../branch-rules takes it, with `shown`
// optional beside it. A `pattern` in the body must be the path's.
export const putBranchRule: ApiHandler = async (context) => {
  await loadRepo(context, "admin");
  const pattern = param(context, "pattern");
  const body = await readJson<Record<string, unknown>>(context.request);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a rule object");
  const { shown, ...rule } = body;
  if (rule["pattern"] !== undefined && rule["pattern"] !== pattern)
    throw new HttpError(
      "unprocessable",
      "pattern in the body must be the one in the path",
    );
  return changeBranchRule(context, {
    shown,
    rule: { ...rule, pattern },
  });
};

// DELETE /api/repos/:owner/:name/branch-rules/<pattern>?shown=: remove
// that rule; 204, also when there was none.
export const deleteBranchRule: ApiHandler = async (context) => {
  const shown = context.url.searchParams.get("shown");
  const response = await changeBranchRule(context, {
    ...(shown === null ? {} : { shown }),
    pattern: param(context, "pattern"),
  });
  if (response.status === 204) return response;
  await response.body?.cancel();
  return noContent();
};
