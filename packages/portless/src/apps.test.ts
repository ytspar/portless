import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AppStore, appIdFor, isSafeLaunchCommand, redactLaunchCommand } from "./apps.js";

describe("AppStore", () => {
  let dir: string;
  let store: AppStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-apps-"));
    store = new AppStore(dir);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("persists a stable app identity with private permissions", () => {
    const input = {
      name: "web",
      hostnames: ["web.localhost"],
      cwd: dir,
      command: ["pnpm", "dev"],
      relaunchArgs: ["--name", "web", "--", "pnpm", "dev"],
      runnable: true,
    };
    const first = store.upsert(input);
    const second = store.upsert(input);
    expect(first.id).toBe(second.id);
    expect(store.load()).toHaveLength(1);
    expect(fs.statSync(store.filePath).mode & 0o777).toBe(0o600);
    expect(first.id).toBe(appIdFor(dir, "web.localhost"));
  });

  it("deletes only the catalog entry", () => {
    const projectFile = path.join(dir, "keep-me.txt");
    fs.writeFileSync(projectFile, "safe");
    const app = store.upsert({
      name: "web",
      hostnames: ["web.localhost"],
      cwd: dir,
      command: ["pnpm", "dev"],
      relaunchArgs: [],
      runnable: true,
    });
    expect(store.delete(app.id)).toBe(true);
    expect(fs.readFileSync(projectFile, "utf8")).toBe("safe");
  });

  it("does not persist credentials in a relaunchable command", () => {
    const command = ["TOKEN=super-secret", "pnpm", "dev", "--api-key=hidden"];
    expect(isSafeLaunchCommand(command)).toBe(false);
    expect(redactLaunchCommand(command)).toEqual([
      "TOKEN=<redacted>",
      "pnpm",
      "dev",
      "--api-key=<redacted>",
    ]);
  });

  it("ignores a corrupt catalog", () => {
    fs.writeFileSync(store.filePath, "not json");
    expect(store.load()).toEqual([]);
  });
});
