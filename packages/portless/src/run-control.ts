import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

const PRIVATE_FILE_MODE = 0o600;

export interface RunRecord {
  runId: string;
  appIds: string[];
  pid: number;
  port: number;
  token: string;
}

function runPath(stateDir: string, runId: string): string {
  if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error("Invalid run ID");
  return path.join(stateDir, "runs", `${runId}.json`);
}

export function loadRunRecord(stateDir: string, runId: string): RunRecord | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(runPath(stateDir, runId), "utf8")) as RunRecord;
    if (
      value.runId !== runId ||
      !Array.isArray(value.appIds) ||
      !value.appIds.every((appId) => /^[a-f0-9]{24}$/.test(appId)) ||
      !Number.isInteger(value.pid) ||
      !Number.isInteger(value.port) ||
      typeof value.token !== "string"
    ) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

export async function startRunControl(
  stateDir: string,
  appIds: string[],
  onStop: () => void
): Promise<{ runId: string; close: () => void }> {
  const runId = randomUUID();
  const token = randomBytes(32).toString("hex");
  const runsDir = path.join(stateDir, "runs");
  fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runsDir, 0o700);

  const server = http.createServer((req, res) => {
    if (
      req.method !== "POST" ||
      req.url !== "/stop" ||
      req.socket.remoteAddress !== "127.0.0.1" ||
      req.headers.authorization !== `Bearer ${token}`
    ) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end('{"ok":true}');
    setImmediate(onStop);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Run control failed to listen");
  const record: RunRecord = { runId, appIds, pid: process.pid, port: address.port, token };
  const filePath = runPath(stateDir, runId);
  fs.writeFileSync(filePath, JSON.stringify(record, null, 2) + "\n", { mode: PRIVATE_FILE_MODE });
  fs.chmodSync(filePath, PRIVATE_FILE_MODE);

  return {
    runId,
    close: () => {
      server.close();
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Already removed or unavailable.
      }
    },
  };
}

export async function requestRunStop(
  stateDir: string,
  appId: string,
  runId: string
): Promise<void> {
  const record = loadRunRecord(stateDir, runId);
  if (!record || !record.appIds.includes(appId))
    throw new Error("App run is no longer controllable");
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: record.port,
        path: "/stop",
        method: "POST",
        headers: { Authorization: `Bearer ${record.token}` },
        timeout: 2_000,
      },
      (res) => {
        res.resume();
        if (res.statusCode === 202) resolve();
        else reject(new Error("App run rejected stop request"));
      }
    );
    req.on("timeout", () => req.destroy(new Error("App run did not respond")));
    req.on("error", reject);
    req.end();
  });
}
