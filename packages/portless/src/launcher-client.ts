import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

export interface LauncherDescriptor {
  port: number;
  token: string;
  pid: number;
}

export interface DashboardActionResult {
  ok: boolean;
  message: string;
}

export function readLauncherDescriptor(stateDir: string): LauncherDescriptor | undefined {
  try {
    const descriptor = JSON.parse(
      fs.readFileSync(path.join(stateDir, "launcher.json"), "utf8")
    ) as LauncherDescriptor;
    if (
      !Number.isInteger(descriptor.port) ||
      typeof descriptor.token !== "string" ||
      !Number.isInteger(descriptor.pid)
    ) {
      return undefined;
    }
    return descriptor;
  } catch {
    return undefined;
  }
}

export async function sendLauncherAction(
  stateDir: string,
  action: "run" | "delete" | "stop-delete",
  appId: string
): Promise<DashboardActionResult> {
  const descriptor = readLauncherDescriptor(stateDir);
  if (!descriptor) return { ok: false, message: "Launcher is offline" };
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: descriptor.port,
        path: `/apps/${appId}/${action}`,
        method: "POST",
        headers: { Authorization: `Bearer ${descriptor.token}` },
        timeout: 5_000,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body) as DashboardActionResult);
          } catch {
            resolve({ ok: false, message: `Launcher returned ${res.statusCode ?? 500}` });
          }
        });
      }
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ ok: false, message: "Launcher is offline" }));
    req.end();
  });
}

export async function stopLauncher(stateDir: string): Promise<void> {
  const descriptor = readLauncherDescriptor(stateDir);
  if (!descriptor) return;
  await new Promise<void>((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: descriptor.port,
        path: "/shutdown",
        method: "POST",
        headers: { Authorization: `Bearer ${descriptor.token}` },
        timeout: 2_000,
      },
      (res) => {
        res.resume();
        res.on("end", resolve);
      }
    );
    req.on("error", () => resolve());
    req.on("timeout", () => {
      req.destroy();
      resolve();
    });
    req.end();
  });
}
