import * as fs from "node:fs";
import * as path from "node:path";
import { LEGACY_SYSTEM_STATE_DIR, USER_STATE_DIR } from "./cli-utils.js";

/** Filenames portless creates under a state directory (allowlisted for clean). */
const PORTLESS_STATE_FILES = [
  "routes.json",
  "routes.lock",
  "apps.json",
  "apps.lock",
  "launcher.json",
  "launcher.log",
  "proxy.pid",
  "proxy.port",
  "proxy.log",
  "proxy.tls",
  "proxy.custom-cert",
  "proxy.tld",
  "proxy.tlds",
  "proxy.lan",
  "ca.trusted",
  "ca.trust-refresh-pending",
  "ca-key.pem",
  "ca.pem",
  "server-key.pem",
  "server.pem",
  "server.csr",
  "server-ext.cnf",
  "ca.srl",
] as const;

const HOST_CERTS_DIR = "host-certs";
const PORTLESS_STATE_DIRS = [HOST_CERTS_DIR, "logs", "runs"] as const;
const CA_IDENTITY_FILES = new Set(["ca-key.pem", "ca.pem", "ca.trust-refresh-pending"]);
/**
 * Durable app history (the local app registry shown on the dashboard). Unlike
 * routes/certs/markers, this is user data that a routine clean should not
 * destroy, so it is preserved unless the caller explicitly opts in.
 */
const HISTORY_FILES = new Set(["apps.json"]);

export type RemovePortlessStateFilesOptions = {
  preserveCAIdentity?: boolean;
  /**
   * Keep durable app history (`apps.json`). Defaults to true so routine cleans
   * never wipe the local app registry; pass false for a full uninstall.
   */
  preserveHistory?: boolean;
};

export type CATrustRemovalResult = {
  removed: boolean;
  error?: string;
};

/**
 * Unique existing state directories to consider for cleanup: user dir, system
 * dir, and PORTLESS_STATE_DIR when set.
 */
export function collectStateDirsForCleanup(): string[] {
  const dirs = new Set<string>();
  const add = (d: string | undefined) => {
    const trimmed = d?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (fs.existsSync(resolved)) dirs.add(resolved);
  };
  add(USER_STATE_DIR);
  add(LEGACY_SYSTEM_STATE_DIR);
  add(process.env.PORTLESS_STATE_DIR);
  return [...dirs];
}

/** Attempt CA trust removal wherever cleanup finds a CA certificate. */
export function attemptCATrustRemovalForCleanup(
  stateDirs: string[],
  untrust: (stateDir: string) => CATrustRemovalResult
): Map<string, CATrustRemovalResult> {
  const results = new Map<string, CATrustRemovalResult>();
  for (const stateDir of stateDirs) {
    if (!fs.existsSync(path.join(stateDir, "ca.pem"))) continue;
    results.set(stateDir, untrust(stateDir));
  }
  return results;
}

/**
 * Best-effort removal of portless state files under dir. Only known filenames
 * are deleted; other files in the directory are left intact.
 */
export function removePortlessStateFiles(
  dir: string,
  options: RemovePortlessStateFilesOptions = {}
): void {
  const preserveHistory = options.preserveHistory ?? true;
  for (const f of PORTLESS_STATE_FILES) {
    if (options.preserveCAIdentity && CA_IDENTITY_FILES.has(f)) continue;
    if (preserveHistory && HISTORY_FILES.has(f)) continue;
    try {
      fs.unlinkSync(path.join(dir, f));
    } catch {
      // ENOENT or permission; non-fatal
    }
  }
  for (const stateDir of PORTLESS_STATE_DIRS) {
    try {
      fs.rmSync(path.join(dir, stateDir), { recursive: true, force: true });
    } catch {
      // non-fatal
    }
  }
}
