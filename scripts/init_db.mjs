#!/usr/bin/env node
/**
 * Safe, idempotent database setup for MicRelay (Prisma 7 + partial unique indexes, ADR-018).
 *  1. No migrations yet  -> `prisma migrate dev --create-only --name init` (SQL only, not applied).
 *  2. Ensure a separate `<ts>_invariants` migration exists (never edits applied migrations).
 *  3. `prisma migrate deploy` applies everything pending (no shadow DB, no prompts).
 *  4. `prisma generate`.
 * Fresh clone (migrations already committed): steps 2-4 only. Use `pnpm db:migrate` for LATER schema changes.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const ROOT = process.cwd();
const migDir = path.join(ROOT, "database/prisma/migrations");

function run(cmd) {
  console.log(`> ${cmd}`);
  execSync(cmd, { stdio: "inherit", cwd: ROOT });
}

const existing = fs.existsSync(migDir)
  ? fs.readdirSync(migDir, { withFileTypes: true }).filter((d) => d.isDirectory())
  : [];

if (existing.length === 0) run("pnpm exec prisma migrate dev --create-only --name init");
run("node scripts/create_invariants_migration.mjs");
run("pnpm exec prisma migrate deploy");
run("pnpm exec prisma generate");
console.log("MicRelay database initialized (schema + invariants) and Prisma client generated.");
