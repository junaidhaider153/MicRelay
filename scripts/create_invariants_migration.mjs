#!/usr/bin/env node
/**
 * ADR-018: ships PostgreSQL partial unique indexes as their OWN Prisma migration (`<ts>_invariants`).
 * - Never edits an already-applied migration (that would break Prisma's checksum validation).
 * - Idempotent: does nothing if a migration containing `one_active_speaker_per_room` already exists.
 * Called by `pnpm db:init`; can be run alone via `pnpm db:invariants`.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const migDir = path.join(ROOT, "database/prisma/migrations");
const sqlDir = path.join(ROOT, "database/sql");

if (!fs.existsSync(migDir)) {
  console.error("No migrations directory yet. Run `pnpm db:init` (it creates the init migration first).");
  process.exit(1);
}
const dirs = fs.readdirSync(migDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
if (dirs.length === 0) {
  console.error("No migration folders found. Run `pnpm db:init`.");
  process.exit(1);
}
const already = dirs.some((d) => {
  const f = path.join(migDir, d, "migration.sql");
  return fs.existsSync(f) && fs.readFileSync(f, "utf8").includes("one_active_speaker_per_room");
});
if (already) {
  console.log("Invariants migration already present. Nothing to do.");
  process.exit(0);
}
const stamp = (BigInt(dirs[dirs.length - 1].slice(0, 14)) + 1n).toString(); // sorts strictly after the latest migration
const body = fs
  .readdirSync(sqlDir)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => `-- ===== MicRelay invariant: ${f} =====\n` + fs.readFileSync(path.join(sqlDir, f), "utf8"))
  .join("\n");
const target = path.join(migDir, `${stamp}_invariants`);
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(path.join(target, "migration.sql"), body.trimEnd() + "\n");
console.log(`Created migration ${path.basename(target)} with DB invariants.`);
