// How to run a CI step locally: for each step of a run, the shell commands
// that run it from a checkout of the run's commit as ore-ci ran it, so an
// agent (or a person) fixing a failure reproduces it without guessing.
// Pure: the pipeline file at the run's commit and the run's record in,
// text out. Never a secret's value: a step's secrets are named, and the
// script stops unless they are set in the local environment.
//
// Limits, said again in docs/how-it-works.md ("CI for agents"): ore-ci
// runs each step in a Sandbox container (CI_RUNNER_IMAGE, with Node.js
// CI_NODE_VERSION first on PATH) from the workspace the steps before it
// left, as user root; a local shell has its own tools, versions and
// files. The script runs the steps whose workspace the step starts from
// first, but not a cache: a step whose cache hit in CI runs its command
// here.

import type { CiRunRecord } from "../catalog/model";
import { queueSteps, scheduledSteps, stepsFor, type CiConfig } from "./config";
import type { CiStepSpec } from "./contract";
import { InputError, resolveInputs, withInputs } from "./inputs";
import { shellQuote } from "./mirror-command";
import { planSteps } from "./plan";

// What every step runs in (ci/Dockerfile, kept equal by
// ci/test/reproduce.test.ts).
export const CI_RUNNER_IMAGE =
  "docker.io/cloudflare/sandbox:0.12.14@sha256:b8175e89ae5efd83987ffd5056f57c28c390fd5706d42ef70fb669e275248e7b";
export const CI_NODE_VERSION = "26.14.0";

// The most narrower commands one step offers, one per failed case.
export const MAX_NARROW_COMMANDS = 5;

export interface Reproduce {
  readonly commit: string;
  // Where the step's command runs: the repository's root.
  readonly workdir: ".";
  readonly image: string;
  readonly node: string;
  // The step's environment besides PATH and CI=true: matrix values and
  // inputs, never a secret.
  readonly env: Readonly<Record<string, string>>;
  // Secrets the step (or a step it starts after) receives: names only.
  readonly secrets: readonly string[];
  // Earlier steps whose workspace the step starts from, first to last;
  // the script runs them first.
  readonly after: readonly string[];
  // The commands, as one POSIX shell script.
  readonly script: string;
  // For a failed vitest step with known failed cases: commands that run
  // just those cases, in place of the step's own command.
  readonly narrow?: readonly string[];
}

// The steps the run executed, as trigger.ts chose them when it started,
// with the run's inputs in each step's env; null for a run whose steps ore
// writes itself (a mirror) or whose inputs the file no longer takes.
export function runSteps(
  config: CiConfig,
  record: Pick<CiRunRecord, "trigger" | "ref" | "schedule" | "inputs">,
): CiStepSpec[] | null {
  if (record.trigger === "mirror" || record.trigger === "pull-mirror")
    return null;
  const forRef = stepsFor(config, record.ref);
  const steps =
    record.trigger === "schedule" && record.schedule !== undefined
      ? scheduledSteps(config, record.ref, record.schedule)
      : record.trigger === "queue" ||
          record.trigger === "schedule" ||
          record.trigger === "preview" ||
          record.trigger === "bisect"
        ? queueSteps(forRef)
        : forRef;
  try {
    return withInputs(steps, resolveInputs(config.inputs, record.inputs));
  } catch (error) {
    if (error instanceof InputError) return null;
    throw error;
  }
}

// Each step's reproduction, by name.
export function reproduceSteps(
  steps: readonly CiStepSpec[],
  sha: string,
): Map<string, Reproduce> {
  const out = new Map<string, Reproduce>();
  const plan = planSteps(steps);
  if (!plan.ok) return out;
  steps.forEach((step, position) => {
    // The chain of workspaces it starts from, oldest first.
    const chain: CiStepSpec[] = [];
    let from = plan.plans[position]?.workspaceFrom ?? null;
    while (from !== null) {
      const earlier = steps[from];
      if (earlier === undefined) break;
      chain.unshift(earlier);
      from = plan.plans[from]?.workspaceFrom ?? null;
    }
    const secrets = [
      ...new Set([...chain, step].flatMap((each) => each.secrets ?? [])),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const lines = [
      `# Step "${step.name}" at ${sha.slice(0, 12)}, as ore CI runs it: with sh, from the`,
      `# repository's root, in ${CI_RUNNER_IMAGE.split("@")[0]} with Node.js ${CI_NODE_VERSION}.`,
      `git checkout --detach ${sha}`,
      "export CI=true",
      ...secrets.map(
        (name) => `: "\${${name}:?set the secret ${name} to run this step}"`,
      ),
    ];
    for (const earlier of chain)
      lines.push(
        `# The workspace step "${earlier.name}" leaves:`,
        `(${envLines(earlier.env)}${earlier.run}\n) || exit`,
      );
    lines.push(`# The step:`, `${envLines(step.env)}${step.run}`);
    out.set(step.name, {
      commit: sha,
      workdir: ".",
      image: CI_RUNNER_IMAGE,
      node: CI_NODE_VERSION,
      env: { ...step.env },
      secrets,
      after: chain.map((each) => each.name),
      script: `${lines.join("\n")}\n`,
    });
  });
  return out;
}

function envLines(env: Readonly<Record<string, string>> | undefined): string {
  // Values are of characters the shell takes literally (CI_ENV_VALUE);
  // quoted anyway.
  return Object.entries(env ?? {})
    .map(([name, value]) => `export ${name}=${shellQuote(value)}\n`)
    .join("");
}

// Flags a vitest command may carry and still be narrowed: none changes
// which tests exist. Anything else (a config, a project, a file filter)
// and no narrower command is offered.
const VITEST_FLAG =
  /^--(reporter|outputFile(\.[A-Za-z0-9_-]+)?|shard|silent|no-color|passWithNoTests|coverage(\.enabled)?)(=[A-Za-z0-9._/:,=-]*)?$/;

// Whether a step's command runs vitest and nothing else, conservatively:
// one line, no shell syntax, `vitest` or `npx vitest` (with `run`, or not)
// and only flags from VITEST_FLAG. `npm test` is not taken to be vitest.
export function runsVitest(run: string): boolean {
  const command = run.trim();
  if (/[\n;&|<>$`(){}\\'"*?]/.test(command)) return false;
  const words = command.split(/\s+/);
  let at = 0;
  if (words[at] === "npx") at++;
  if (words[at] !== "vitest") return false;
  at++;
  if (words[at] === "run") at++;
  return words.slice(at).every((word) => VITEST_FLAG.test(word));
}

// A test file as a JUnit report names it, if it plainly is one: a
// relative path of safe characters to a JavaScript or TypeScript file.
const TEST_FILE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/@+-]{1,300}\.[cm]?[jt]sx?$/;

export interface CaseRef {
  readonly name: string;
  readonly file?: string;
  readonly classname?: string;
}

// Commands that run only the given failed cases of a vitest step: the
// case's file, and its own name (the last part of vitest's "a > b > c")
// as a literal pattern. Cases without a plain test file are left out.
export function vitestNarrow(
  run: string,
  cases: readonly CaseRef[],
): string[] | undefined {
  if (!runsVitest(run)) return undefined;
  const commands: string[] = [];
  for (const each of cases) {
    const file = [each.file, each.classname].find(
      (candidate) => candidate !== undefined && TEST_FILE.test(candidate),
    );
    if (file === undefined) continue;
    const leaf = each.name.split(" > ").pop()?.trim() ?? "";
    if (leaf === "") continue;
    const pattern = leaf.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    const command = `npx vitest run ${shellQuote(file)} -t ${shellQuote(pattern)}`;
    if (!commands.includes(command)) commands.push(command);
    if (commands.length === MAX_NARROW_COMMANDS) break;
  }
  return commands.length === 0 ? undefined : commands;
}
