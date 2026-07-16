import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { AppStore } from "./apps.js";
import type { DashboardActionResult } from "./launcher-client.js";
import { requestRunStop } from "./run-control.js";
import { RouteStore } from "./routes.js";

const PRIVATE_FILE_MODE = 0o600;

function reply(res: http.ServerResponse, status: number, result: DashboardActionResult): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(result));
}

export async function startLauncherServer(stateDir: string, entryScript: string): Promise<void> {
  const token = randomBytes(32).toString("hex");
  const apps = new AppStore(stateDir);
  const routes = new RouteStore(stateDir);
  const starting = new Set<string>();
  const server = http.createServer(async (req, res) => {
    if (
      req.socket.remoteAddress !== "127.0.0.1" ||
      req.method !== "POST" ||
      req.headers.authorization !== `Bearer ${token}`
    ) {
      reply(res, 403, { ok: false, message: "Forbidden" });
      return;
    }
    if (req.url === "/shutdown") {
      reply(res, 200, { ok: true, message: "Launcher stopped" });
      setImmediate(() => process.kill(process.pid, "SIGTERM"));
      return;
    }
    const match = /^\/apps\/([a-f0-9]{24})\/(run|delete|stop-delete)$/.exec(req.url ?? "");
    if (!match) {
      reply(res, 404, { ok: false, message: "Unknown action" });
      return;
    }
    const [, appId, action] = match;
    const app = apps.get(appId!);
    if (!app) {
      reply(res, 404, { ok: false, message: "App is no longer in history" });
      return;
    }
    const activeRoute = routes.loadRoutes().find((route) => route.appId === appId);
    try {
      if (action === "run") {
        if (activeRoute) throw new Error("App is already running");
        if (starting.has(app.id)) throw new Error("App is already starting");
        if (!app.runnable) throw new Error("This command must be relaunched from a terminal");
        const realCwd = fs.realpathSync(app.cwd);
        if (realCwd !== app.cwd)
          throw new Error("Project path changed and needs terminal confirmation");
        const logDir = path.join(stateDir, "logs");
        fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
        const log = fs.openSync(path.join(logDir, `${app.id}.log`), "a", PRIVATE_FILE_MODE);
        starting.add(app.id);
        const child = spawn(process.execPath, [entryScript, ...app.relaunchArgs], {
          cwd: app.cwd,
          detached: true,
          stdio: ["ignore", log, log],
          env: { ...process.env, PORTLESS_RESUME_APP: app.id },
        });
        child.once("error", () => starting.delete(app.id));
        child.once("spawn", () => setTimeout(() => starting.delete(app.id), 5_000).unref());
        child.unref();
        fs.closeSync(log);
        reply(res, 202, { ok: true, message: "App is starting" });
        return;
      }
      if (action === "delete") {
        if (activeRoute) throw new Error("Stop the app before deleting it");
        apps.delete(app.id);
        try {
          fs.unlinkSync(path.join(stateDir, "logs", `${app.id}.log`));
        } catch {
          // No log to remove.
        }
        reply(res, 200, { ok: true, message: "App deleted" });
        return;
      }
      if (!activeRoute?.runId) throw new Error("App is no longer controllable");
      await requestRunStop(stateDir, app.id, activeRoute.runId);
      apps.delete(app.id);
      reply(res, 202, { ok: true, message: "App stopped and deleted" });
    } catch (error) {
      reply(res, 409, {
        ok: false,
        message: error instanceof Error ? error.message : "Action failed",
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Launcher failed to listen");
  const descriptorPath = path.join(stateDir, "launcher.json");
  fs.writeFileSync(
    descriptorPath,
    JSON.stringify({ port: address.port, token, pid: process.pid }, null, 2) + "\n",
    { mode: PRIVATE_FILE_MODE }
  );
  fs.chmodSync(descriptorPath, PRIVATE_FILE_MODE);

  let cleanupStarted = false;
  const cleanup = () => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    clearInterval(healthInterval);
    try {
      fs.unlinkSync(descriptorPath);
    } catch {
      // Already removed.
    }
    server.close(() => process.exit(0));
  };
  const healthInterval = setInterval(() => {
    try {
      const descriptor = JSON.parse(fs.readFileSync(descriptorPath, "utf8")) as { pid?: number };
      if (descriptor.pid === process.pid) return;
    } catch {
      // State directory or descriptor was removed.
    }
    cleanup();
  }, 1_000);
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}
