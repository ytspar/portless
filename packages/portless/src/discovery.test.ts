import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverPortlessApps, tokenizeShellScript } from "./discovery.js";

function writePackage(
  directory: string,
  manifest: Record<string, unknown>,
  extraFiles: Record<string, string> = {}
): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify(manifest, null, 2));
  for (const [name, value] of Object.entries(extraFiles)) {
    fs.writeFileSync(path.join(directory, name), value);
  }
}

describe("discoverPortlessApps", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-discovery-"));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("tokenizes shell operators without splitting quoted commands", () => {
    expect(tokenizeShellScript('A=1 portless run vite&&echo done "pnpm dev:portless"')).toEqual([
      "A=1",
      "portless",
      "run",
      "vite",
      "&&",
      "echo",
      "done",
      "pnpm dev:portless",
    ]);
  });

  it("discovers explicit and inferred app names", () => {
    writePackage(path.join(root, "explicit"), {
      name: "ignored-name",
      scripts: { dev: "portless run --name places next dev" },
    });
    writePackage(path.join(root, "inferred"), {
      name: "@scope/forage-data",
      scripts: { dev: "portless run next dev --turbopack" },
    });

    const result = discoverPortlessApps(root, ["localhost"]);
    expect(result.apps.map((entry) => entry.app.name)).toEqual(["forage-data", "places"]);
    expect(result.apps.every((entry) => entry.app.runnable)).toBe(true);
  });

  it("resolves bare Portless scripts through package config", () => {
    writePackage(path.join(root, "configured"), {
      name: "roboredline-server",
      packageManager: "pnpm@10.0.0",
      scripts: { dev: "WATCHPACK_POLLING=true portless", "dev:app": "next dev" },
      portless: { name: "roboredline", script: "dev:app" },
    });

    const [entry] = discoverPortlessApps(root, ["localhost"]).apps;
    expect(entry?.app.name).toBe("roboredline");
    expect(entry?.app.command).toEqual(["pnpm", "run", "dev:app"]);
    expect(entry?.app.relaunchArgs).toEqual([]);
    expect(entry?.notes).toContain("environment assignments before Portless are not persisted");
  });

  it("marks commands behind external wrappers as non-runnable", () => {
    writePackage(path.join(root, "secret-wrapper"), {
      name: "security1000",
      scripts: {
        dev: "pnpm infisical-env --env dev -- portless run --name security1000 node server.mjs",
      },
    });

    const [entry] = discoverPortlessApps(root, ["localhost"]).apps;
    expect(entry?.app.name).toBe("security1000");
    expect(entry?.app.runnable).toBe(false);
    expect(entry?.app.relaunchArgs).toEqual([]);
    expect(entry?.runnableReason).toContain("command wrapper");
  });

  it("never persists credentials from Portless arguments", () => {
    writePackage(path.join(root, "credentialed"), {
      scripts: { dev: "portless run --token top-secret pnpm dev:app" },
    });

    const result = discoverPortlessApps(root, ["localhost"]);
    expect(result.apps).toHaveLength(1);
    expect(result.apps[0]?.app.runnable).toBe(false);
    expect(result.apps[0]?.app.relaunchArgs).toEqual([]);
    expect(result.apps[0]?.app.command).toContain("<redacted>");
    expect(JSON.stringify(result)).not.toContain("top-secret");
  });

  it("prefers the dev script and ignores reserved Portless commands", () => {
    writePackage(path.join(root, "variants"), {
      name: "rimowa-price-tracker",
      scripts: {
        "dev:noenv": "portless rimowa pnpm dev:noenv:direct",
        "dev:prune": "portless prune",
        dev: "portless rimowa pnpm dev:direct",
      },
    });

    const result = discoverPortlessApps(root, ["localhost"]);
    expect(result.apps).toHaveLength(1);
    expect(result.apps[0]?.scriptName).toBe("dev");
    expect(result.apps[0]?.app.command).toEqual(["pnpm", "dev:direct"]);
  });

  it("reports malformed manifests and skips dependencies, worktrees, and Portless source", () => {
    const malformed = path.join(root, "malformed");
    fs.mkdirSync(malformed);
    fs.writeFileSync(path.join(malformed, "package.json"), "{");
    writePackage(path.join(root, "node_modules", "hidden"), {
      scripts: { dev: "portless hidden vite" },
    });
    writePackage(path.join(root, "portless"), {
      name: "portless-monorepo",
      scripts: { dev: "portless source vite" },
    });
    const worktree = path.join(root, "linked-worktree");
    writePackage(worktree, { scripts: { dev: "portless worktree vite" } });
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: elsewhere");

    const result = discoverPortlessApps(root, ["localhost"]);
    expect(result.apps).toEqual([]);
    expect(result.warnings).toEqual([
      expect.stringMatching(/Could not parse .*malformed[\\/]package\.json$/),
    ]);
  });
});
