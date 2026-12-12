import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_CI_OUTPUT_BYTES,
  MAX_CI_REPORT_BYTES,
} from "../../src/ci/contract";
import { SPOOL_DIR, liveKey, outputKey, reportKey } from "../src/outputs";
import { runnerOptions } from "../src/steps";
import {
  UPLOADS_ENV,
  copyLive,
  fileBytes,
  finishUploads,
  keepFile,
  liveLoop,
  parseUploads,
  shellQuote,
  uploadsValue,
  type FileEvent,
  type UploadBucket,
  type UploadContainer,
  type UploadPlan,
} from "../src/uploads";

const RUN = "ci-ore-abc";

function plan(kinds: Partial<UploadPlan>): UploadPlan {
  return {
    runId: RUN,
    step: "build",
    outputs: false,
    reports: false,
    live: false,
    ...kinds,
  };
}

// A container whose spool is a real directory: commands run in sh with
// SPOOL_DIR pointed there, files are read from disk in small chunks.
function diskContainer(spool: string): UploadContainer & { ran: string[] } {
  const ran: string[] = [];
  const local = (text: string) => text.replaceAll(SPOOL_DIR, spool);
  return {
    ran,
    exec: async (command) => {
      ran.push(command);
      const result = spawnSync("sh", ["-c", local(command)], {
        encoding: "utf8",
      });
      return { exitCode: result.status ?? 1, stdout: result.stdout };
    },
    read: async (path) => {
      const bytes = readFileSync(local(path));
      return (async function* () {
        for (let at = 0; at < bytes.length; at += 7)
          yield new Uint8Array(bytes.subarray(at, at + 7));
      })();
    },
  };
}

// A bucket in memory that stores what a stream yields, as R2 would.
function memoryBucket(): UploadBucket & {
  objects: Map<string, { bytes: Uint8Array; type: string }>;
  puts: number;
  failPuts: number;
} {
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  const bucket = {
    objects,
    puts: 0,
    failPuts: 0,
    putStream: async (
      key: string,
      size: number,
      body: AsyncIterable<Uint8Array>,
      type: string,
    ) => {
      bucket.puts++;
      if (bucket.failPuts > 0) {
        bucket.failPuts--;
        throw new Error("R2 refused the put");
      }
      const parts: number[] = [];
      for await (const chunk of body) parts.push(...chunk);
      if (parts.length !== size)
        throw new Error(`expected ${size} bytes, got ${parts.length}`);
      objects.set(key, { bytes: new Uint8Array(parts), type });
    },
    putText: async (key: string, text: string, type: string) => {
      bucket.puts++;
      objects.set(key, { bytes: new TextEncoder().encode(text), type });
    },
    head: async (key: string) => {
      const object = objects.get(key);
      return object === undefined ? null : { size: object.bytes.length };
    },
  };
  return bucket;
}

function spoolDir(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "ore-uploads-")), "spool");
  mkdirSync(dir);
  return dir;
}

describe("the upload plan", () => {
  it("names the kinds and the step, and reads back", () => {
    const value = uploadsValue(`${RUN}/build`, {
      outputs: true,
      reports: false,
      live: true,
    });
    expect(value).toBe(`outputs,live:${RUN}/build`);
    expect(parseUploads(value ?? undefined)).toEqual(
      plan({ outputs: true, live: true }),
    );
  });

  it("is nothing without a kind or a key ore-ci makes", () => {
    const all = { outputs: true, reports: true, live: true };
    expect(
      uploadsValue(`${RUN}/build`, {
        outputs: false,
        reports: false,
        live: false,
      }),
    ).toBeNull();
    expect(uploadsValue(undefined, all)).toBeNull();
    expect(uploadsValue("../../etc/x", all)).toBeNull();
    for (const value of [
      undefined,
      "",
      `${RUN}/build`,
      `:${RUN}/build`,
      `secrets:${RUN}/build`,
      `outputs:${RUN}/../x`,
      `outputs:${RUN}`,
    ])
      expect(parseUploads(value)).toBeNull();
  });

  it("is what the Worker gives a step", () => {
    const options = runnerOptions(
      {
        name: "build",
        run: "make",
        timeoutMinutes: 5,
        outputs: ["dist"],
        reports: ["junit.xml"],
      },
      {},
      `${RUN}/build`,
    );
    expect(parseUploads(options.env?.[UPLOADS_ENV])).toEqual(
      plan({ outputs: true, reports: true, live: true }),
    );
  });
});

describe("keeping a file", () => {
  it("streams it into the bucket and checks its size there", async () => {
    const spool = spoolDir();
    const bytes = new Uint8Array(1000).map((_, i) => (i * 37) % 256);
    writeFileSync(join(spool, "outputs.tar.gz"), bytes);
    const bucket = memoryBucket();
    const kept = await keepFile(
      diskContainer(spool),
      bucket,
      `${SPOOL_DIR}/outputs.tar.gz`,
      "k",
      MAX_CI_OUTPUT_BYTES,
      "application/gzip",
    );
    expect(kept).toEqual({ kind: "kept", size: 1000 });
    expect(bucket.objects.get("k")?.bytes).toEqual(bytes);
    expect(bucket.objects.get("k")?.type).toBe("application/gzip");
  });

  it("says when there is nothing, or too much, without sending a byte", async () => {
    const spool = spoolDir();
    const bucket = memoryBucket();
    const container = diskContainer(spool);
    expect(
      await keepFile(container, bucket, `${SPOOL_DIR}/x`, "k", 10, "t"),
    ).toEqual({ kind: "missing" });
    writeFileSync(join(spool, "x"), "eleven byte");
    expect(
      await keepFile(container, bucket, `${SPOOL_DIR}/x`, "k", 10, "t"),
    ).toEqual({ kind: "over", size: 11 });
    expect(bucket.puts).toBe(0);
  });

  it("tries three times, then says why it failed", async () => {
    const spool = spoolDir();
    writeFileSync(join(spool, "x"), "data");
    const bucket = memoryBucket();
    bucket.failPuts = 2;
    expect(
      await keepFile(
        diskContainer(spool),
        bucket,
        `${SPOOL_DIR}/x`,
        "k",
        10,
        "t",
      ),
    ).toEqual({ kind: "kept", size: 4 });
    bucket.failPuts = 3;
    bucket.objects.clear();
    expect(
      await keepFile(
        diskContainer(spool),
        bucket,
        `${SPOOL_DIR}/x`,
        "k",
        10,
        "t",
      ),
    ).toEqual({ kind: "failed", reason: "R2 refused the put" });
  });

  it("fails when R2 holds a different size", async () => {
    const spool = spoolDir();
    writeFileSync(join(spool, "x"), "data");
    const bucket = memoryBucket();
    bucket.head = async () => ({ size: 3 });
    expect(
      await keepFile(
        diskContainer(spool),
        bucket,
        `${SPOOL_DIR}/x`,
        "k",
        10,
        "t",
      ),
    ).toEqual({ kind: "failed", reason: "stored 3 of 4 bytes" });
  });
});

describe("after the command", () => {
  it("keeps the reports whatever the status, and never changes it", async () => {
    const spool = spoolDir();
    writeFileSync(join(spool, "reports.tar.gz"), "reports");
    const bucket = memoryBucket();
    const failed = await finishUploads(
      plan({ reports: true }),
      2,
      diskContainer(spool),
      bucket,
    );
    expect(failed).toEqual({
      exitCode: 2,
      lines: ["ore: kept the step's test reports"],
      errors: [],
    });
    expect(bucket.objects.has(reportKey(RUN, "build"))).toBe(true);
    bucket.failPuts = 3;
    const refused = await finishUploads(
      plan({ reports: true }),
      0,
      diskContainer(spool),
      bucket,
    );
    expect(refused.exitCode).toBe(0);
    expect(refused.lines).toEqual([
      "ore: the step's test reports could not be uploaded",
    ]);
    expect(refused.errors).toEqual(["test reports: R2 refused the put"]);
    // None written: the wrapper said so already.
    const none = await finishUploads(
      plan({ reports: true }),
      0,
      diskContainer(spoolDir()),
      memoryBucket(),
    );
    expect(none).toEqual({ exitCode: 0, lines: [], errors: [] });
  });

  it("refuses reports over their limit", async () => {
    const spool = spoolDir();
    writeFileSync(
      join(spool, "reports.tar.gz"),
      new Uint8Array(MAX_CI_REPORT_BYTES + 1),
    );
    const bucket = memoryBucket();
    const over = await finishUploads(
      plan({ reports: true }),
      0,
      diskContainer(spool),
      bucket,
    );
    expect(over.exitCode).toBe(0);
    expect(over.lines[0]).toContain("over the limit");
    expect(bucket.puts).toBe(0);
  });

  it("keeps the outputs only after a pass, and fails the step without them", async () => {
    const spool = spoolDir();
    writeFileSync(join(spool, "outputs.tar.gz"), "outputs");
    const bucket = memoryBucket();
    // A failed command's outputs are never uploaded.
    expect(
      await finishUploads(
        plan({ outputs: true }),
        3,
        diskContainer(spool),
        bucket,
      ),
    ).toEqual({ exitCode: 3, lines: [], errors: [] });
    expect(bucket.puts).toBe(0);
    expect(
      await finishUploads(
        plan({ outputs: true }),
        0,
        diskContainer(spool),
        bucket,
      ),
    ).toEqual({
      exitCode: 0,
      lines: ["ore: kept the step's outputs (7 bytes)"],
      errors: [],
    });
    expect(
      new TextDecoder().decode(
        bucket.objects.get(outputKey(RUN, "build"))?.bytes,
      ),
    ).toBe("outputs");
    bucket.failPuts = 3;
    const refused = await finishUploads(
      plan({ outputs: true }),
      0,
      diskContainer(spool),
      bucket,
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.lines).toEqual([
      "ore: the step's outputs could not be uploaded",
    ]);
    const missing = await finishUploads(
      plan({ outputs: true }),
      0,
      diskContainer(spoolDir()),
      memoryBucket(),
    );
    expect(missing.exitCode).toBe(1);
    expect(missing.lines).toEqual(["ore: the step's outputs were not packed"]);
  });

  it("uploads what the real wrapper packed", async () => {
    const work = mkdtempSync(join(tmpdir(), "ore-wrapped-"));
    const spool = join(work, "spool");
    mkdirSync(join(work, "dist"));
    writeFileSync(join(work, "dist", "app.js"), "console.log(1)");
    writeFileSync(join(work, "junit.xml"), "<testsuite/>");
    const options = runnerOptions(
      {
        name: "build",
        run: "echo built",
        timeoutMinutes: 5,
        outputs: ["dist"],
        reports: ["junit.xml"],
      },
      {},
      `${RUN}/build`,
    );
    const ran = spawnSync("sh", ["-c", options.command], {
      encoding: "utf8",
      cwd: work,
      env: {
        PATH: process.env["PATH"] ?? "",
        ORE_SPOOL: spool,
      } as unknown as NodeJS.ProcessEnv,
    });
    expect(ran.status).toBe(0);
    const bucket = memoryBucket();
    const finished = await finishUploads(
      parseUploads(options.env?.[UPLOADS_ENV]) as UploadPlan,
      ran.status ?? 1,
      diskContainer(spool),
      bucket,
    );
    expect(finished.exitCode).toBe(0);
    expect(finished.lines).toEqual([
      "ore: kept the step's test reports",
      expect.stringMatching(/^ore: kept the step's outputs \(\d+ bytes\)$/),
    ]);
    const archive = join(work, "back.tar.gz");
    writeFileSync(
      archive,
      bucket.objects.get(outputKey(RUN, "build"))?.bytes ?? new Uint8Array(),
    );
    expect(
      spawnSync("tar", ["-tzf", archive], { encoding: "utf8" }).stdout,
    ).toContain("dist/app.js");
  });
});

describe("the live tail", () => {
  it("is copied when it changed", async () => {
    const spool = spoolDir();
    const container = diskContainer(spool);
    const bucket = memoryBucket();
    const live = plan({ live: true });
    expect(await copyLive(live, container, bucket, null)).toBeNull();
    expect(bucket.puts).toBe(0);
    writeFileSync(join(spool, "live"), "line 1\n");
    expect(await copyLive(live, container, bucket, null)).toBe("line 1\n");
    expect(await copyLive(live, container, bucket, "line 1\n")).toBe(
      "line 1\n",
    );
    expect(bucket.puts).toBe(1);
    expect(bucket.objects.get(liveKey(RUN, "build"))?.type).toBe(
      "text/plain; charset=utf-8",
    );
  });

  it("is copied until told to stop, through failures", async () => {
    const spool = spoolDir();
    writeFileSync(join(spool, "live"), "a");
    const container = diskContainer(spool);
    const bucket = memoryBucket();
    let rounds = 0;
    const realPut = bucket.putText;
    bucket.putText = async (key, text, type) => {
      if (rounds === 1) throw new Error("R2 refused the put");
      await realPut(key, text, type);
    };
    await liveLoop(plan({ live: true }), container, bucket, async () => {
      rounds++;
      writeFileSync(join(spool, "live"), `round ${rounds}`);
      return rounds <= 3;
    });
    expect(rounds).toBe(4);
    expect(
      new TextDecoder().decode(
        bucket.objects.get(liveKey(RUN, "build"))?.bytes,
      ),
    ).toBe("round 3");
  });
});

describe("a file stream", () => {
  async function* events(list: FileEvent[]) {
    yield* list;
  }
  const collect = async (list: FileEvent[]) => {
    const parts: number[] = [];
    for await (const chunk of fileBytes(events(list))) parts.push(...chunk);
    return new Uint8Array(parts);
  };

  it("decodes base64 chunks byte for byte, and text as UTF-8", async () => {
    const bytes = new Uint8Array([0, 255, 31, 139, 8, 10]);
    expect(
      await collect([
        { type: "metadata", encoding: "base64" },
        {
          type: "chunk",
          data: btoa(String.fromCharCode(...bytes.slice(0, 3))),
        },
        { type: "chunk", data: btoa(String.fromCharCode(...bytes.slice(3))) },
        { type: "complete" },
      ]),
    ).toEqual(bytes);
    expect(
      new TextDecoder().decode(
        await collect([
          { type: "metadata", encoding: "utf-8" },
          { type: "chunk", data: "héllo" },
          { type: "complete" },
        ]),
      ),
    ).toBe("héllo");
  });

  it("fails rather than end short", async () => {
    await expect(
      collect([
        { type: "metadata", encoding: "base64" },
        { type: "chunk", data: "AA==" },
      ]),
    ).rejects.toThrow(/ended before it completed/);
    await expect(
      collect([{ type: "metadata" }, { type: "error", error: "gone" }]),
    ).rejects.toThrow(/gone/);
    await expect(collect([{ type: "chunk", data: "AA==" }])).rejects.toThrow(
      /before metadata/,
    );
  });
});

describe("lines for the step's output", () => {
  it("are quoted for the shell whatever they hold", () => {
    const line = `ore: the step's "outputs" $HOME \`x\` \\ done`;
    const printed = spawnSync(
      "sh",
      ["-c", `printf '%s\\n' ${shellQuote(line)}`],
      {
        encoding: "utf8",
      },
    );
    expect(printed.stdout).toBe(`${line}\n`);
  });
});
