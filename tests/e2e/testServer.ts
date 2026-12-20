import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const API_DIR = path.join(REPO_ROOT, "apps/api");

export interface E2eServerHandle {
  baseUrl: string;
  truncateDatabase: () => Promise<void>;
  stop: () => Promise<void>;
}

function resolveTsxCli(): string {
  const candidates = [
    path.join(API_DIR, "node_modules", "tsx", "dist", "cli.mjs"),
    path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Unable to locate tsx CLI (checked: ${candidates.join(", ")})`);
}

export async function startE2eServer(port = 4179): Promise<E2eServerHandle> {
  const indexHtmlPath = path.join(REPO_ROOT, "apps/web/dist/index.html");
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(
      `Built SPA missing at ${indexHtmlPath}. Run "pnpm run build" before running Playwright E2E tests.`
    );
  }

  const tsxCli = resolveTsxCli();
  const scriptPath = path.join(REPO_ROOT, "tests/e2e/e2eServerProcess.ts");

  const child: ChildProcess = spawn(process.execPath, [tsxCli, scriptPath], {
    cwd: API_DIR,
    env: {
      ...process.env,
      E2E_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out waiting for E2E server startup. stderr=${stderr}`));
    }, 20_000);

    let stdoutBuffer = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString();
      const match = /E2E_READY\s+(http:\/\/\S+)/.exec(stdoutBuffer);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });

    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`E2E server exited prematurely (code=${code}). stderr=${stderr}`));
    });
  });

  const truncateDatabase = async (): Promise<void> => {
    const res = await fetch(`${baseUrl}/__e2e/truncate`, { method: "POST" });
    if (!res.ok) {
      throw new Error(`Failed to truncate E2E database (${res.status})`);
    }
  };

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null) return;

    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });

    try {
      await fetch(`${baseUrl}/__e2e/shutdown`, { method: "POST" });
    } catch {
      child.kill("SIGTERM");
    }

    const fallbackTimer = setTimeout(() => {
      if (child.exitCode === null) {
        child.kill();
      }
    }, 5_000);

    try {
      await exited;
    } finally {
      clearTimeout(fallbackTimer);
    }
  };

  return { baseUrl, truncateDatabase, stop };
}
