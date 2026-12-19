import { execSync } from "node:child_process";
import path from "node:path";
import dotenv from "dotenv";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

export default function globalSetup(): void {
  dotenv.config({ path: path.join(REPO_ROOT, ".env") });

  const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
  if (!testDbUrl) {
    throw new Error(
      "TEST_DATABASE_URL must be set to run integration tests (see .env.example)"
    );
  }

  let dbName: string;
  try {
    dbName = new URL(testDbUrl).pathname.replace(/^\//, "");
  } catch {
    throw new Error("TEST_DATABASE_URL is not a valid PostgreSQL connection URL");
  }

  // Guardrail: never allow integration tests to migrate/truncate a non-test database.
  if (!/test/i.test(dbName)) {
    throw new Error(
      `Refusing to run integration tests against non-test database "${dbName}". TEST_DATABASE_URL must target a *_test database.`
    );
  }

  execSync("pnpm exec prisma migrate deploy", {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: testDbUrl,
    },
  });
}
