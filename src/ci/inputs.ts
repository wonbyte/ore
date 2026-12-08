// A pipeline's inputs: values a run started by hand may set, which every
// step receives as INPUT_<NAME> in its environment.
//
//   "inputs": {
//     "target": { "description": "Where to", "default": "staging",
//                 "options": ["staging", "production"] },
//     "verbose": { "default": "false" }
//   }
//
// Up to MAX_CI_INPUTS, each named like a matrix key. A value is up to 100
// characters the shell takes literally inside single quotes (letters,
// digits and `._/:@+=,-`; it may be empty). Runs that are not started by
// hand (pushes, schedules, merge queues) get each input's default: for an
// input without one, its first option, or "" when it has no options. A
// run whose inputs differ from the defaults is its own run, even for a
// commit that already ran. Only an admin may set inputs for a run whose
// steps use secrets.

import { CI_INPUT_VALUE, MAX_CI_INPUTS, type CiStepSpec } from "./contract";

export const CI_INPUT_NAME = /^[a-z][a-z0-9_]{0,19}$/;
export const MAX_CI_INPUT_OPTIONS = 20;
export const MAX_CI_INPUT_DESCRIPTION = 200;

export interface CiInput {
  readonly name: string;
  readonly description: string;
  readonly default: string;
  // When present, the only values the input takes.
  readonly options?: readonly string[];
}

export class InputError extends Error {}

function value(entry: unknown, what: string): string {
  if (typeof entry !== "string" || !CI_INPUT_VALUE.test(entry))
    throw new InputError(
      `${what} must be at most 100 letters, digits or ._/:@+=,- characters`,
    );
  return entry;
}

// Validates `inputs` as written in .ore/ci.json.
export function parseInputs(raw: unknown): CiInput[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new InputError('"inputs" must be an object');
  const entries = Object.entries(raw);
  if (entries.length > MAX_CI_INPUTS)
    throw new InputError(`"inputs" may name at most ${MAX_CI_INPUTS}`);
  return entries.map(([name, spec]) => {
    if (!CI_INPUT_NAME.test(name))
      throw new InputError(
        `input "${name}" must be a lowercase letter, then up to 19 lowercase letters, digits or _`,
      );
    if (typeof spec !== "object" || spec === null || Array.isArray(spec))
      throw new InputError(`input "${name}" must be an object`);
    const fields: Record<string, unknown> = Object.fromEntries(
      Object.entries(spec),
    );
    for (const key of Object.keys(fields))
      if (!["description", "default", "options"].includes(key))
        throw new InputError(`input "${name}" has an unknown field "${key}"`);
    const description = fields["description"] ?? "";
    if (
      typeof description !== "string" ||
      description.length > MAX_CI_INPUT_DESCRIPTION
    )
      throw new InputError(
        `input "${name}": description must be text of at most ${MAX_CI_INPUT_DESCRIPTION} characters`,
      );
    let options: string[] | undefined;
    if (fields["options"] !== undefined) {
      const list = fields["options"];
      if (
        !Array.isArray(list) ||
        list.length === 0 ||
        list.length > MAX_CI_INPUT_OPTIONS
      )
        throw new InputError(
          `input "${name}": options must list 1 to ${MAX_CI_INPUT_OPTIONS} values`,
        );
      options = list.map((entry) => value(entry, `input "${name}": an option`));
      if (new Set(options).size !== options.length)
        throw new InputError(`input "${name}": options repeat a value`);
    }
    const fallback =
      fields["default"] === undefined
        ? (options?.[0] ?? "")
        : value(fields["default"], `input "${name}": default`);
    if (options !== undefined && !options.includes(fallback))
      throw new InputError(
        `input "${name}": default must be one of its options`,
      );
    return {
      name,
      description,
      default: fallback,
      ...(options !== undefined ? { options } : {}),
    };
  });
}

// The inputs a run gets: the defaults, with `given` (a run started by
// hand) over them. Throws InputError for an input the pipeline does not
// declare or a value it does not take.
export function resolveInputs(
  inputs: readonly CiInput[],
  given: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const declared = new Map(inputs.map((input) => [input.name, input]));
  for (const name of Object.keys(given))
    if (!declared.has(name))
      throw new InputError(`the pipeline has no input "${name}"`);
  const resolved: Record<string, string> = {};
  for (const input of inputs) {
    const chosen = given[input.name] ?? input.default;
    value(chosen, `input "${input.name}"`);
    if (input.options !== undefined && !input.options.includes(chosen))
      throw new InputError(
        `input "${input.name}" must be one of ${input.options.join(", ")}`,
      );
    resolved[input.name] = chosen;
  }
  return resolved;
}

// Whether `resolved` differs from the defaults.
export function differsFromDefaults(
  inputs: readonly CiInput[],
  resolved: Readonly<Record<string, string>>,
): boolean {
  return inputs.some((input) => resolved[input.name] !== input.default);
}

// The steps with the inputs in each one's environment.
export function withInputs(
  steps: readonly CiStepSpec[],
  resolved: Readonly<Record<string, string>>,
): CiStepSpec[] {
  const names = Object.keys(resolved);
  if (names.length === 0) return [...steps];
  const env = Object.fromEntries(
    names.map((name) => [`INPUT_${name.toUpperCase()}`, resolved[name]!]),
  );
  return steps.map((step) => ({ ...step, env: { ...step.env, ...env } }));
}

// A run's key for inputs that differ from the defaults (CI_RUN_KEY: a
// hash, as values may hold characters a key may not).
export async function inputsKey(
  resolved: Readonly<Record<string, string>>,
): Promise<string> {
  const text = JSON.stringify(
    Object.entries(resolved).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  const hex = [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `inputs:${hex}`;
}
