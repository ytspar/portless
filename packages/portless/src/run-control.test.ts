import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadRunRecord, requestRunStop, startRunControl } from "./run-control.js";

describe("run control", () => {
  let dir: string;
  const closers: Array<() => void> = [];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-run-control-"));
  });

  afterEach(() => {
    for (const close of closers.splice(0)) close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses a private capability record and lets the wrapper stop itself", async () => {
    const appId = "a".repeat(24);
    const onStop = vi.fn();
    const control = await startRunControl(dir, [appId], onStop);
    closers.push(control.close);

    const recordPath = path.join(dir, "runs", `${control.runId}.json`);
    if (process.platform !== "win32") {
      expect(fs.statSync(recordPath).mode & 0o777).toBe(0o600);
    }
    expect(loadRunRecord(dir, control.runId)?.appIds).toEqual([appId]);

    await requestRunStop(dir, appId, control.runId);
    await vi.waitFor(() => expect(onStop).toHaveBeenCalledOnce());
  });

  it("rejects an app ID that is not part of the run", async () => {
    const control = await startRunControl(dir, ["a".repeat(24)], () => {});
    closers.push(control.close);
    await expect(requestRunStop(dir, "b".repeat(24), control.runId)).rejects.toThrow(
      "no longer controllable"
    );
  });
});
