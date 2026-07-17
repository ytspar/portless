import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fixOwnership } from "./utils.js";

const APPS_VERSION = 1;
const PRIVATE_FILE_MODE = 0o600;
const LOCK_TIMEOUT_MS = 10_000;

export interface AppRecord {
  id: string;
  name: string;
  hostnames: string[];
  cwd: string;
  command: string[];
  relaunchArgs: string[];
  launchGroup?: string[];
  runnable: boolean;
  createdAt: string;
  lastRunAt: string;
  lastExitCode?: number;
}

export type AppRecordInput = Omit<AppRecord, "id" | "createdAt" | "lastRunAt">;
export type ImportStatus = "created" | "updated" | "unchanged";

interface AppsFile {
  version: typeof APPS_VERSION;
  apps: AppRecord[];
}

const SECRET_PATTERN =
  /(?:^|[_-])(token|secret|password|passwd|api[_-]?key|private[_-]?key)(?:$|[_-])/i;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isAppRecord(value: unknown): value is AppRecord {
  if (!value || typeof value !== "object") return false;
  const app = value as AppRecord;
  return (
    /^[a-f0-9]{24}$/.test(app.id) &&
    typeof app.name === "string" &&
    isStringArray(app.hostnames) &&
    typeof app.cwd === "string" &&
    isStringArray(app.command) &&
    isStringArray(app.relaunchArgs) &&
    (app.launchGroup === undefined || isStringArray(app.launchGroup)) &&
    typeof app.runnable === "boolean" &&
    typeof app.createdAt === "string" &&
    typeof app.lastRunAt === "string"
  );
}

export function appIdFor(cwd: string, hostname: string): string {
  return createHash("sha256")
    .update(`${path.resolve(cwd)}\0${hostname}`)
    .digest("hex")
    .slice(0, 24);
}

export function isSafeLaunchCommand(command: readonly string[]): boolean {
  return command.every((arg) => {
    if (/^--?(?:token|secret|password|passwd|api[-_]?key|private[-_]?key)(?:$|=)/i.test(arg)) {
      return false;
    }
    if (/^[a-z]+:\/\/[^/\s:@]+:[^@\s]+@/i.test(arg)) return false;
    const assignment = /^([^=]+)=(.*)$/.exec(arg);
    if (!assignment) return true;
    const key = assignment[1] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return false;
    return !SECRET_PATTERN.test(key);
  });
}

export function redactLaunchCommand(command: readonly string[]): string[] {
  const redacted: string[] = [];
  let redactNext = false;
  for (const arg of command) {
    if (redactNext) {
      redacted.push("<redacted>");
      redactNext = false;
      continue;
    }
    if (/^--?(?:token|secret|password|passwd|api[-_]?key|private[-_]?key)$/i.test(arg)) {
      redacted.push(arg);
      redactNext = true;
      continue;
    }
    if (/^[a-z]+:\/\/[^/\s:@]+:[^@\s]+@/i.test(arg)) {
      redacted.push("<redacted-url>");
      continue;
    }
    const assignment = /^([^=]+)=(.*)$/.exec(arg);
    if (!assignment) {
      redacted.push(arg);
      continue;
    }
    const key = assignment[1] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || SECRET_PATTERN.test(key)) {
      redacted.push(`${key}=<redacted>`);
      continue;
    }
    redacted.push(arg);
  }
  return redacted;
}

export class AppStore {
  readonly filePath: string;
  private readonly lockPath: string;
  private static readonly sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

  constructor(readonly dir: string) {
    this.filePath = path.join(dir, "apps.json");
    this.lockPath = path.join(dir, "apps.lock");
  }

  load(): AppRecord[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object") return [];
      const file = parsed as Partial<AppsFile>;
      if (file.version !== APPS_VERSION || !Array.isArray(file.apps)) return [];
      return file.apps.filter(isAppRecord);
    } catch {
      return [];
    }
  }

  get(id: string): AppRecord | undefined {
    return this.load().find((app) => app.id === id);
  }

  upsert(input: AppRecordInput): AppRecord {
    return this.withLock(() => {
      const now = new Date().toISOString();
      const id = appIdFor(input.cwd, input.hostnames[0] ?? input.name);
      const apps = this.load();
      const existing = apps.find((app) => app.id === id);
      const record: AppRecord = {
        ...input,
        id,
        createdAt: existing?.createdAt ?? now,
        lastRunAt: now,
      };
      this.save([...apps.filter((app) => app.id !== id), record]);
      return record;
    });
  }

  importDiscovered(input: AppRecordInput): { record: AppRecord; status: ImportStatus } {
    return this.withLock(() => {
      const now = new Date().toISOString();
      const id = appIdFor(input.cwd, input.hostnames[0] ?? input.name);
      const apps = this.load();
      const existing = apps.find((app) => app.id === id);
      const effective = existing?.runnable && !input.runnable ? existing : input;
      const record: AppRecord = {
        ...effective,
        id,
        createdAt: existing?.createdAt ?? now,
        lastRunAt: existing?.lastRunAt ?? now,
        ...(existing?.lastExitCode === undefined ? {} : { lastExitCode: existing.lastExitCode }),
      };
      const comparable = (app: AppRecord) => ({
        name: app.name,
        hostnames: app.hostnames,
        cwd: app.cwd,
        command: app.command,
        relaunchArgs: app.relaunchArgs,
        launchGroup: app.launchGroup,
        runnable: app.runnable,
      });
      const status: ImportStatus = !existing
        ? "created"
        : JSON.stringify(comparable(existing)) === JSON.stringify(comparable(record))
          ? "unchanged"
          : "updated";
      if (status !== "unchanged") {
        this.save([...apps.filter((app) => app.id !== id), record]);
      }
      return { record: existing && status === "unchanged" ? existing : record, status };
    });
  }

  delete(id: string): boolean {
    return this.withLock(() => {
      const apps = this.load();
      const next = apps.filter((app) => app.id !== id);
      if (next.length === apps.length) return false;
      this.save(next);
      return true;
    });
  }

  updateExit(id: string, exitCode: number): void {
    this.withLock(() => {
      const apps = this.load();
      const app = apps.find((candidate) => candidate.id === id);
      if (!app) return;
      app.lastExitCode = exitCode;
      this.save(apps);
    });
  }

  private withLock<T>(operation: () => T): T {
    fs.mkdirSync(this.dir, { recursive: true });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (true) {
      try {
        fs.mkdirSync(this.lockPath);
        break;
      } catch {
        try {
          if (Date.now() - fs.statSync(this.lockPath).mtimeMs > LOCK_TIMEOUT_MS) {
            fs.rmSync(this.lockPath, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) throw new Error("Failed to acquire app history lock");
        Atomics.wait(AppStore.sleepBuffer, 0, 0, 20);
      }
    }
    try {
      return operation();
    } finally {
      fs.rmSync(this.lockPath, { recursive: true, force: true });
    }
  }

  private save(apps: AppRecord[]): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ version: APPS_VERSION, apps }, null, 2) + "\n", {
      mode: PRIVATE_FILE_MODE,
    });
    fs.chmodSync(temporary, PRIVATE_FILE_MODE);
    fs.renameSync(temporary, this.filePath);
    fs.chmodSync(this.filePath, PRIVATE_FILE_MODE);
    fixOwnership(this.filePath);
  }
}
