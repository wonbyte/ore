// A pipeline's inputs: declared in .ore/ci.json, set by a run started by
// hand (API or the CI page's form), given to every step as INPUT_<NAME>,
// and the defaults for every other run.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import { parseCiConfig } from "../src/ci/config";
import type { CiStartRequest } from "../src/ci/contract";
import { InputError, parseInputs, resolveInputs } from "../src/ci/inputs";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  finishRuns,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

describe("pipeline inputs", () => {
  it("are declared with defaults and options", () => {
    expect(
      parseInputs({
        target: {
          description: "Where to",
          options: ["staging", "production"],
        },
        verbose: { default: "false" },
        tag: {},
      }),
    ).toEqual([
      {
        name: "target",
        description: "Where to",
        default: "staging",
        options: ["staging", "production"],
      },
      { name: "verbose", description: "", default: "false" },
      { name: "tag", description: "", default: "" },
    ]);
    for (const bad of [
      [],
      { Target: {} },
      { t: { default: "a b" } },
      { t: { default: "it's" } },
      { t: { options: [] } },
      { t: { options: ["a", "a"] } },
      { t: { options: ["a"], default: "b" } },
      { t: { extra: 1 } },
      { a: {}, b: {}, c: {}, d: {}, e: {}, f: {} },
    ])
      expect(() => parseInputs(bad), JSON.stringify(bad)).toThrow(InputError);
    // In the file: an invalid input makes the pipeline invalid.
    const steps = [{ name: "t", run: "x" }];
    expect(
      parseCiConfig(JSON.stringify({ inputs: { t: { default: "$x" } }, steps }))
        .ok,
    ).toBe(false);
  });

  it("resolve over the defaults, refusing what the pipeline does not take", () => {
    const inputs = parseInputs({
      target: { options: ["staging", "production"] },
      note: { default: "none" },
    });
    expect(resolveInputs(inputs)).toEqual({ target: "staging", note: "none" });
    expect(resolveInputs(inputs, { target: "production" })).toEqual({
      target: "production",
      note: "none",
    });
    expect(() => resolveInputs(inputs, { target: "dev" })).toThrow(InputError);
    expect(() => resolveInputs(inputs, { other: "x" })).toThrow(InputError);
    expect(() => resolveInputs(inputs, { note: "a;b" })).toThrow(InputError);
  });
});

const PIPELINE = JSON.stringify({
  inputs: {
    target: { description: "Where to", options: ["staging", "production"] },
    note: { default: "none" },
  },
  steps: [
    { name: "test", run: "npm test" },
    { name: "build", run: "make", matrix: { node: ["20", "22"] } },
  ],
});

async function commitWith(config: string, message: string) {
  const readme = await blob(`readme ${message}\n`);
  const file = await blob(config);
  const dir = await tree([{ mode: "100644", name: "ci.json", oid: file.oid }]);
  const root = await tree([
    { mode: "40000", name: ".ore", oid: dir.oid },
    { mode: "100644", name: "README", oid: readme.oid },
  ]);
  const head = await commit({ tree: root.oid, message });
  const objects: GitObject[] = [readme, file, dir, root, head];
  return { oid: head.oid, objects };
}

async function pushMain(
  user: TestUser,
  name: string,
  next: { oid: string; objects: GitObject[] },
) {
  const response = await call(
    "POST",
    `/${user.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(user.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: next.oid }],
        next.objects,
        "report-status",
      ),
    },
  );
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(user.login, name)),
  );
}

async function started(sha: string): Promise<CiStartRequest[]> {
  const all = (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
  return all.filter((entry) => entry.sha === sha);
}

const envOf = (request: CiStartRequest, step: string) =>
  request.steps.find((s) => s.name === step)?.env;

describe("runs with inputs", () => {
  it("give every step the inputs, defaults unless set by hand", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(PIPELINE, "first");
    await pushMain(owner, name, head);
    const pushed = await waitFor(async () => (await started(head.oid))[0]);
    expect(envOf(pushed, "test")).toEqual({
      INPUT_TARGET: "staging",
      INPUT_NOTE: "none",
    });
    expect(envOf(pushed, "build-20")).toEqual({
      MATRIX_NODE: "20",
      INPUT_TARGET: "staging",
      INPUT_NOTE: "none",
    });
    expect(pushed.key).toBeUndefined();

    const start = (body: unknown) =>
      call("POST", `/api/repos/${owner.login}/${name}/ci/runs`, {
        token: owner.token,
        body,
      });
    // The defaults set by hand: the run the commit already has.
    const same = await start({ ref: "main", inputs: { target: "staging" } });
    expect(same.status).toBe(200);
    await finishRuns(owner.token, `${owner.login}/${name}`);
    // Other values: a run of its own, recording them.
    const prod = await start({
      ref: "main",
      inputs: { target: "production", note: "v1.2/rc:1" },
    });
    expect(prod.status, await prod.clone().text()).toBe(202);
    const record = (await prod.json()) as {
      id: string;
      inputs?: Record<string, string>;
    };
    expect(record.inputs).toEqual({ target: "production", note: "v1.2/rc:1" });
    const custom = (await started(head.oid)).find(
      (entry) => entry.key !== undefined,
    );
    expect(custom?.key).toMatch(/^inputs:[0-9a-f]{16}$/);
    expect(envOf(custom!, "test")).toEqual({
      INPUT_TARGET: "production",
      INPUT_NOTE: "v1.2/rc:1",
    });

    // Refused, and nothing recorded: an unknown input, a value not taken.
    const before = (await started(head.oid)).length;
    for (const inputs of [
      { other: "x" },
      { target: "dev" },
      { note: "a b" },
      { note: 3 },
      ["x"],
    ]) {
      const refused = await start({ ref: "main", inputs });
      expect(refused.status, JSON.stringify(inputs)).toBe(422);
    }
    expect((await started(head.oid)).length).toBe(before);

    // What the run form shows.
    const listed = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/ci/inputs`, {
        token: owner.token,
      })
    ).json()) as { ref: string; inputs: { name: string }[] };
    expect(listed.ref).toBe("refs/heads/main");
    expect(listed.inputs.map((input) => input.name)).toEqual([
      "target",
      "note",
    ]);
  });

  it("are set from the CI page's form", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(PIPELINE, "form");
    await pushMain(owner, name, head);
    await waitFor(async () => (await started(head.oid))[0]);
    await finishRuns(owner.token, `${owner.login}/${name}`);

    const FORM = "application/x-www-form-urlencoded";
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const post = (fields: Record<string, string>) =>
      call("POST", `/${owner.login}/${name}/ci`, {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams({
          csrf,
          ref: "main",
          ...fields,
        }).toString(),
      });

    // As the page sends them: each field beside the value it started
    // from. Only a changed field is sent, so an untouched one is the
    // picked ref's default.
    const ran = await post({
      "input.target": "production",
      "default.target": "staging",
      "input.note": "none",
      "default.note": "none",
    });
    expect(ran.status).toBe(303);
    expect(ran.headers.get("location")).toMatch(
      new RegExp(`^/${owner.login}/${name}/ci/ci-`),
    );
    const custom = (await started(head.oid)).find(
      (entry) => entry.key !== undefined,
    );
    expect(envOf(custom!, "test")).toEqual({
      INPUT_TARGET: "production",
      INPUT_NOTE: "none",
    });
    // A text field cleared on purpose sends "".
    await finishRuns(owner.token, `${owner.login}/${name}`);
    await post({
      "input.target": "staging",
      "default.target": "staging",
      "input.note": "",
      "default.note": "none",
    });
    expect(
      (await started(head.oid))
        .map((entry) => envOf(entry, "test"))
        .some((vars) => vars?.["INPUT_NOTE"] === ""),
    ).toBe(true);
    const refused = await post({
      "input.target": "dev",
      "default.target": "staging",
    });
    expect(refused.status).toBe(303);
    expect(refused.headers.get("location")).toContain("error=ci-inputs");
  });

  it("are an admin's to set when a step uses secrets", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}`;
    expect(
      (
        await call("PUT", `${path}/collaborators/${writer.login}`, {
          token: owner.token,
          body: { role: "write" },
        })
      ).status,
    ).toBe(200);
    const head = await commitWith(
      JSON.stringify({
        inputs: { target: { options: ["staging", "production"] } },
        steps: [{ name: "deploy", run: "make deploy", secrets: ["TOKEN"] }],
      }),
      "secret inputs",
    );
    await pushMain(owner, name, head);
    const start = (user: TestUser, body: unknown) =>
      call("POST", `${path}/ci/runs`, { token: user.token, body });
    const message = async (response: Response) =>
      ((await response.json()) as { reason?: string }).reason ??
      String(response.status);

    const byWriter = await start(writer, {
      ref: "main",
      inputs: { target: "production" },
    });
    expect(byWriter.status).toBe(422);
    expect(await message(byWriter)).toMatch(/only an admin may set them/);
    // The defaults are not refused for this (main has no admin rule, so
    // the secrets themselves are refused, as before), and neither is an
    // admin's choice.
    for (const [user, inputs] of [
      [writer, undefined],
      [owner, { target: "production" }],
    ] as const) {
      const response = await start(user, { ref: "main", inputs });
      expect(await message(response)).not.toMatch(/only an admin/);
    }
  });
});
