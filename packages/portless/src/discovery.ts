import * as fs from "node:fs";
import * as path from "node:path";
import { appIdFor, isSafeLaunchCommand, redactLaunchCommand } from "./apps.js";
import type { AppRecordInput } from "./apps.js";
import { inferProjectName, truncateLabel } from "./auto.js";
import { detectPackageManager, hasScript, loadPackagePortlessConfig } from "./config.js";
import type { AppConfig } from "./config.js";
import { parseHostnames } from "./utils.js";

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".next",
  ".nuxt",
  ".output",
  ".turbo",
  ".vercel",
  ".venv",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "vendor",
]);

const SHELL_OPERATORS = new Set(["&&", "||", ";", "|"]);
const RESERVED_COMMANDS = new Set([
  "alias",
  "apps",
  "clean",
  "doctor",
  "get",
  "hosts",
  "launcher",
  "list",
  "proxy",
  "prune",
  "service",
  "trust",
]);

interface PackageManifest {
  name?: string;
  scripts?: Record<string, unknown>;
}

export interface DiscoveredApp {
  app: AppRecordInput;
  id: string;
  packageJson: string;
  scriptName: string;
  runnableReason?: string;
  notes: string[];
}

export interface DiscoveryResult {
  apps: DiscoveredApp[];
  warnings: string[];
  packageCount: number;
}

interface Invocation {
  args: string[];
  prefix: string[];
}

function flushToken(tokens: string[], current: string): string {
  if (current) tokens.push(current);
  return "";
}

/** Tokenize only the shell features needed to isolate Portless invocations. */
export function tokenizeShellScript(script: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let index = 0; index < script.length; index++) {
    const character = script[index]!;
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (character === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (character === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      const pair = script.slice(index, index + 2);
      if (pair === "&&" || pair === "||") {
        current = flushToken(tokens, current);
        tokens.push(pair);
        index++;
        continue;
      }
      if (character === ";" || character === "|") {
        current = flushToken(tokens, current);
        tokens.push(character);
        continue;
      }
      if (/\s/.test(character)) {
        current = flushToken(tokens, current);
        continue;
      }
    }
    current += character;
  }
  flushToken(tokens, current);
  return tokens;
}

function isPortlessToken(token: string): boolean {
  return /^(?:portless|portless\.cmd|portless\.exe)$/i.test(path.basename(token));
}

function findInvocations(script: string): Invocation[] {
  const tokens = tokenizeShellScript(script);
  const invocations: Invocation[] = [];
  for (let index = 0; index < tokens.length; index++) {
    if (!isPortlessToken(tokens[index]!)) continue;
    let start = index - 1;
    while (start >= 0 && !SHELL_OPERATORS.has(tokens[start]!)) start--;
    let end = index + 1;
    while (end < tokens.length && !SHELL_OPERATORS.has(tokens[end]!)) end++;
    invocations.push({
      prefix: tokens.slice(start + 1, index),
      args: tokens.slice(index + 1, end),
    });
  }
  return invocations;
}

function normalizeName(name: string): string {
  return name
    .split(".")
    .map((label) => truncateLabel(label))
    .join(".");
}

function inferredName(packageDir: string, config: AppConfig | null): string {
  return normalizeName(config?.name ?? inferProjectName(packageDir).name);
}

function isEnvironmentAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function wrapperReason(prefix: string[]): string | undefined {
  if (prefix.every((token) => token === "env" || isEnvironmentAssignment(token))) {
    return undefined;
  }
  return "launch depends on a command wrapper before Portless";
}

function configuredCommand(
  packageDir: string,
  sourceScript: string,
  config: AppConfig | null,
  scriptOverride?: string
): { command: string[]; reason?: string } {
  let target = scriptOverride ?? config?.script ?? "dev";
  if (target === sourceScript && hasScript(`${sourceScript}:app`, packageDir)) {
    target = `${sourceScript}:app`;
  }
  if (target === sourceScript) {
    return {
      command: [],
      reason: `bare Portless script resolves back to package script "${sourceScript}"`,
    };
  }
  if (!hasScript(target, packageDir)) {
    return { command: [], reason: `configured package script "${target}" does not exist` };
  }
  return { command: [detectPackageManager(packageDir), "run", target] };
}

function commandAfterFlags(args: string[], start: number): string[] {
  let index = start;
  while (index < args.length) {
    const token = args[index]!;
    if (token === "--") return args.slice(index + 1);
    if (!token.startsWith("-")) return args.slice(index);
    if (token === "--name" || token === "--app-port" || token === "--script") index += 2;
    else index++;
  }
  return [];
}

function optionValue(args: string[], option: string): string | undefined {
  const index = args.indexOf(option);
  const value = index === -1 ? undefined : args[index + 1];
  return value && !value.startsWith("-") ? value : undefined;
}

function parseInvocation(
  packageDir: string,
  packageJson: string,
  scriptName: string,
  invocation: Invocation,
  config: AppConfig | null,
  tlds: readonly string[]
): DiscoveredApp | null {
  const notes: string[] = [];
  const args = invocation.args;
  const wrapper = wrapperReason(invocation.prefix);
  if (invocation.prefix.some(isEnvironmentAssignment)) {
    notes.push("environment assignments before Portless are not persisted");
  }

  let name: string;
  let command: string[];
  let relaunchArgs = [...args];
  let reason = wrapper;

  if (args.length === 0 || args[0] === "--script") {
    name = inferredName(packageDir, config);
    const configured = configuredCommand(
      packageDir,
      scriptName,
      config,
      optionValue(args, "--script")
    );
    command = configured.command;
    reason ??= configured.reason;
  } else if (args[0] === "run") {
    name = normalizeName(optionValue(args, "--name") ?? inferredName(packageDir, config));
    command = commandAfterFlags(args, 1);
    if (command.length === 0) {
      const configured = configuredCommand(packageDir, scriptName, config);
      command = configured.command;
      reason ??= configured.reason;
    }
  } else if (args[0] === "--name") {
    const explicitName = args[1];
    if (!explicitName) return null;
    name = normalizeName(explicitName);
    command = commandAfterFlags(args, 2);
  } else {
    if (RESERVED_COMMANDS.has(args[0]!)) return null;
    name = normalizeName(args[0]!);
    command = commandAfterFlags(args, 1);
  }

  const relaunchArgsAreSafe = isSafeLaunchCommand(args);
  if (command.length === 0) reason ??= "no server command could be inferred";
  if (command.length > 0 && !isSafeLaunchCommand(command)) {
    reason ??= "the inferred command contains environment data or credential-like arguments";
  }
  if (!relaunchArgsAreSafe) {
    reason ??= "the Portless arguments contain environment data or credential-like values";
  }
  const runnable = !reason;
  if (!runnable) relaunchArgs = [];
  const canonicalCwd = fs.realpathSync(packageDir);
  const hostnames = parseHostnames(name, tlds);
  const app: AppRecordInput = {
    name,
    hostnames,
    cwd: canonicalCwd,
    command:
      command.length > 0 && relaunchArgsAreSafe
        ? redactLaunchCommand(command)
        : redactLaunchCommand(["portless", ...args]),
    relaunchArgs,
    runnable,
  };
  return {
    app,
    id: appIdFor(canonicalCwd, hostnames[0] ?? name),
    packageJson,
    scriptName,
    ...(reason ? { runnableReason: reason } : {}),
    notes,
  };
}

function preference(app: DiscoveredApp): number {
  if (app.scriptName === "dev") return app.app.runnable ? 0 : 10;
  if (app.scriptName === "dev:portless") return app.app.runnable ? 1 : 11;
  return app.app.runnable ? 2 : 12;
}

function shouldSkipDirectory(name: string): boolean {
  return SKIPPED_DIRECTORIES.has(name) || name.startsWith(".");
}

export function discoverPortlessApps(root: string, tlds: readonly string[]): DiscoveryResult {
  const resolvedRoot = fs.realpathSync(root);
  const warnings: string[] = [];
  const discovered: DiscoveredApp[] = [];
  let packageCount = 0;

  const visit = (directory: string): void => {
    if (directory !== resolvedRoot) {
      try {
        if (fs.lstatSync(path.join(directory, ".git")).isFile()) return;
      } catch {
        // The directory is not a linked Git worktree.
      }
    }

    const packageJson = path.join(directory, "package.json");
    let manifest: PackageManifest | null = null;
    if (fs.existsSync(packageJson)) {
      try {
        manifest = JSON.parse(fs.readFileSync(packageJson, "utf8")) as PackageManifest;
        packageCount++;
      } catch {
        warnings.push(`Could not parse ${packageJson}`);
      }
    }
    if (manifest?.name === "portless-monorepo") return;

    if (manifest?.scripts && typeof manifest.scripts === "object") {
      let config: AppConfig | null = null;
      try {
        config = loadPackagePortlessConfig(directory);
      } catch (error) {
        warnings.push(
          `Could not load Portless config from ${packageJson}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      for (const [scriptName, value] of Object.entries(manifest.scripts)) {
        if (typeof value !== "string" || !value.includes("portless")) continue;
        for (const invocation of findInvocations(value)) {
          try {
            const app = parseInvocation(
              directory,
              packageJson,
              scriptName,
              invocation,
              config,
              tlds
            );
            if (app) discovered.push(app);
          } catch (error) {
            warnings.push(
              `Could not infer ${packageJson} script "${scriptName}": ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
      }
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      warnings.push(`Could not read ${directory}`);
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || shouldSkipDirectory(entry.name)) {
        continue;
      }
      visit(path.join(directory, entry.name));
    }
  };

  visit(resolvedRoot);
  const byId = new Map<string, DiscoveredApp>();
  for (const app of discovered.sort((left, right) => {
    return (
      left.app.cwd.localeCompare(right.app.cwd) ||
      preference(left) - preference(right) ||
      left.scriptName.localeCompare(right.scriptName)
    );
  })) {
    const existing = byId.get(app.id);
    if (!existing || preference(app) < preference(existing)) byId.set(app.id, app);
  }

  return {
    apps: [...byId.values()].sort((left, right) =>
      (left.app.hostnames[0] ?? left.app.name).localeCompare(
        right.app.hostnames[0] ?? right.app.name
      )
    ),
    warnings,
    packageCount,
  };
}
