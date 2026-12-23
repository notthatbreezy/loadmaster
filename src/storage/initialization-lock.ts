import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { performance } from "node:perf_hooks";
import { toNamespacedPath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

async function tryAcquire(port: number): Promise<Server | null> {
  const server = createServer((socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(null);
      else reject(error);
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve(server));
  });
}

/** Kernel-owned exclusion: process exit releases the socket, without stale files or takeover. */
export async function withInitializationLock<T>(
  home: string,
  initialize: () => T | Promise<T>,
  timeoutMs = 30_000,
): Promise<T> {
  mkdirSync(home, { recursive: true });
  const realHome = realpathSync(home);
  const canonicalHome = process.platform === "win32" ? toNamespacedPath(realHome).toLowerCase() : realHome;
  const digest = createHash("sha256").update(canonicalHome).digest();
  const port = 10_000 + digest.readUInt32BE(0) % 20_000;
  const deadline = performance.now() + timeoutMs;
  let owner: Server | null = null;
  while (!owner) {
    owner = await tryAcquire(port);
    if (owner) break;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for Loadmaster initialization for this Copilot home. Its loopback lock port ${port} is busy; an active owner is never displaced. Retry after the other initialization or local listener exits.`);
    }
    await delay(Math.min(100, remaining));
  }
  const acquired = owner;
  try {
    return await initialize();
  } finally {
    await new Promise<void>((resolve, reject) => acquired.close((error) => error ? reject(error) : resolve()));
  }
}
