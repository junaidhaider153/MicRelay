#!/usr/bin/env node
/**
 * MicRelay documentation / Antigravity / Prisma 7 / security-invariant consistency checker (v1.4).
 * Run before every commit: `node scripts/check_consistency.mjs` (or `pnpm run check:docs`).
 * Dependency-free on purpose (runs before `pnpm install`).
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const errors = [];
const warnings = [];
const LIMIT_CHARS = 12000; // Antigravity rule/workflow file limit

const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
function mustExist(rel) {
  if (!exists(rel)) {
    errors.push(`Missing required file: ${rel}`);
    return null;
  }
  return path.join(ROOT, rel);
}
function read(rel) {
  const full = mustExist(rel);
  return full ? fs.readFileSync(full, "utf8") : "";
}
function listMd(dirRel) {
  const dir = path.join(ROOT, dirRel);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")) : [];
}

// 1. Required files ---------------------------------------------------------
const requiredFiles = [
  "AGENTS.md", "ANTIGRAVITY_MASTER_PROMPT.md", "README.md", "SECURITY.md", ".env.example", ".nvmrc",
  "docker-compose.yml", "Dockerfile", "package.json", "pnpm-workspace.yaml", "prisma.config.ts", "tsconfig.base.json",
  ".github/workflows/ci.yml",
  "configs/room_policy.yaml", "configs/audio_dsp.yaml", "configs/agent.yaml",
  "database/prisma/schema.prisma", "database/sql/001_partial_unique_active_speaker.sql",
  "infrastructure/postgres/init-test-db.sql",
  "packages/contracts/package.json", "packages/contracts/tsconfig.json",
  "packages/contracts/src/index.ts", "packages/contracts/src/schemas.ts", "packages/contracts/src/events.ts",
  "scripts/create_invariants_migration.mjs", "scripts/init_db.mjs",
  ".agents/workflows/bootstrap.md", ".agents/workflows/next-ticket.md",
  "docs/PRD.md", "docs/TRD.md", "docs/TDD.md", "docs/SRS.md", "docs/ROADMAP.md", "docs/MVP_FAST_TRACK.md",
  "docs/DEVELOPMENT_PLAN.md", "docs/AI_AGENT_ARCHITECTURE.md", "docs/DATABASE_SCHEMA.md", "docs/API_DOCUMENTATION.md",
  "docs/TESTING_STRATEGY.md", "docs/ARCHITECTURE.md", "docs/DECISION_LOG.md", "docs/UI_SPEC.md",
  "docs/RESEARCH_AND_VERIFICATION.md", "docs/ANTIGRAVITY_GUIDE.md", "docs/CHANGELOG.md",
  "docs/DEPLOYMENT.md", "docs/AUDIT_REPORT_v1.3.md", "docs/AUDIT_REPORT_v1.4.md", "docs/START_HERE.md",
];
for (const f of requiredFiles) mustExist(f);

// 2. AGENTS.md: no frontmatter, <= 12,000 characters --------------------------
const agentsMd = read("AGENTS.md");
if (agentsMd.startsWith("---")) errors.push("AGENTS.md must NOT contain YAML frontmatter.");
if (agentsMd.length > LIMIT_CHARS) errors.push(`AGENTS.md has ${agentsMd.length} chars (> ${LIMIT_CHARS} Antigravity limit).`);

// 3. Rules: flat folder, trigger frontmatter, <= 12,000 chars -----------------
const rulesDir = path.join(ROOT, ".agents/rules");
if (fs.existsSync(rulesDir)) {
  for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
    if (entry.isDirectory()) { errors.push(`.agents/rules/${entry.name} is a subfolder — rules folder must be flat.`); continue; }
    if (!entry.name.endsWith(".md")) continue;
    const txt = fs.readFileSync(path.join(rulesDir, entry.name), "utf8");
    if (txt.length > LIMIT_CHARS) errors.push(`.agents/rules/${entry.name} exceeds ${LIMIT_CHARS} chars.`);
    if (!txt.startsWith("---\n") || !/trigger:\s*(always_on|manual|model_decision|glob)/.test(txt))
      errors.push(`.agents/rules/${entry.name} missing valid frontmatter 'trigger'.`);
  }
}

// 4. Workflows: description frontmatter, <= 12,000 chars ----------------------
for (const f of listMd(".agents/workflows")) {
  const txt = read(`.agents/workflows/${f}`);
  if (txt.length > LIMIT_CHARS) errors.push(`.agents/workflows/${f} exceeds ${LIMIT_CHARS} chars.`);
  if (!txt.startsWith("---\n") || !/description:\s*\S/.test(txt)) errors.push(`.agents/workflows/${f} missing 'description' frontmatter.`);
}

// 5. Skills: name matches folder ----------------------------------------------
const skillsDir = path.join(ROOT, ".agents/skills");
if (fs.existsSync(skillsDir)) {
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
    if (!fs.existsSync(skillFile)) { errors.push(`Skill folder .agents/skills/${entry.name} is missing SKILL.md`); continue; }
    const txt = fs.readFileSync(skillFile, "utf8");
    const match = txt.match(/^---\s*[\s\S]*?name:\s*([^\n\r]+)/);
    if (!match || match[1].trim().replace(/^["']|["']$/g, "") !== entry.name)
      errors.push(`Skill .agents/skills/${entry.name}/SKILL.md frontmatter 'name' must match folder name.`);
    if (txt.length > LIMIT_CHARS) errors.push(`Skill ${entry.name} exceeds ${LIMIT_CHARS} chars.`);
  }
}

// 6. Mandatory DB invariants (SQL source) --------------------------------------
const sql = read("database/sql/001_partial_unique_active_speaker.sql");
if (!sql.includes("one_active_speaker_per_room") || !sql.includes("WHERE ended_at IS NULL"))
  errors.push("Missing mandatory partial unique index 'one_active_speaker_per_room' in database/sql/.");
if (!sql.includes("one_open_voice_request_per_participant"))
  errors.push("Missing 'one_open_voice_request_per_participant' index in database/sql/.");

// 7. Config invariants ---------------------------------------------------------
if (!/enabled:\s*false/.test(read("configs/agent.yaml"))) errors.push("configs/agent.yaml must keep enabled: false for MVP (ADR-008).");
const policyCfg = read("configs/room_policy.yaml");
if (!/max_active_speakers:\s*1/.test(policyCfg)) errors.push("configs/room_policy.yaml must keep max_active_speakers: 1 (ADR-004).");
for (const key of ["approval_grace_seconds", "disconnect_cut_seconds", "reaper_interval_ms", "media_token_ttl_seconds", "host_session_ttl_hours", "participant_session_ttl_hours", "cut_reconciliation_timeout_ms"]) {
  if (!new RegExp(`${key}:\\s*\\d+`).test(policyCfg)) errors.push(`configs/room_policy.yaml is missing numeric key '${key}'.`);
}
const ttl = Number((policyCfg.match(/media_token_ttl_seconds:\s*(\d+)/) || [])[1]);
if (ttl > 180) errors.push("media_token_ttl_seconds must be <= 180.");

// 8. Contracts <-> policy limits -----------------------------------------------
const schemasTs = read("packages/contracts/src/schemas.ts");
const lim = (k) => Number((schemasTs.match(new RegExp(`${k}:\\s*(\\d+)`)) || [])[1]);
const pol = (k) => Number((policyCfg.match(new RegExp(`${k}:\\s*(\\d+)`)) || [])[1]);
if (lim("displayNameMax") !== pol("max_display_name_length")) errors.push("LIMITS.displayNameMax != room_policy.yaml max_display_name_length.");
if (lim("textQuestionMax") !== pol("max_text_question_length")) errors.push("LIMITS.textQuestionMax != room_policy.yaml max_text_question_length.");
if (lim("publicCodeLength") !== pol("short_code_length")) errors.push("LIMITS.publicCodeLength != room_policy.yaml short_code_length.");
if (/"CREATED"|"LOCKED"/.test(schemasTs.match(/RoomStatusSchema[^\n]*\n?[^\n]*/)?.[0] || "")) errors.push("RoomStatusSchema must be OPEN|REVOKING|ENDED (lock is a boolean).");
if (!schemasTs.includes("idempotencyKey")) errors.push("contracts must use `idempotencyKey` for client retry keys.");

// 9. Prisma 7 rules --------------------------------------------------------------
const schemaPrisma = read("database/prisma/schema.prisma");
const dsBlock = schemaPrisma.match(/datasource\s+db\s*\{[\s\S]*?\}/);
if (dsBlock && /^\s*url\s*=/m.test(dsBlock[0])) errors.push("schema.prisma datasource must NOT contain `url` (Prisma 7 reads prisma.config.ts).");
if (/provider\s*=\s*"prisma-client-js"/.test(schemaPrisma)) errors.push('schema.prisma generator must use provider = "prisma-client".');
for (const t of ["model Organization", "model User ", "model RoomHost"]) if (schemaPrisma.includes(t)) errors.push(`schema.prisma contains '${t.trim()}' — Phase 4 tables belong in a T4.1 migration, not the MVP schema.`);
if (!/armDeadlineAt/.test(schemaPrisma) || !/locked\s+Boolean/.test(schemaPrisma)) errors.push("schema.prisma must define SpeakingSession.armDeadlineAt and Room.locked.");

// 10. docker-compose: never mount database/sql into initdb.d ---------------------
const compose = read("docker-compose.yml").replace(/^\s*#.*$/gm, "");
if (/database\/sql[^\n]*docker-entrypoint-initdb\.d/.test(compose)) errors.push("docker-compose.yml must not mount database/sql into initdb.d; use `pnpm db:init`.");

// 11. Migrations: invariants must live in some migration; never edit applied ones ---
const migRoot = path.join(ROOT, "database/prisma/migrations");
if (fs.existsSync(migRoot)) {
  const migs = fs.readdirSync(migRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  if (migs.length > 0) {
    const has = migs.some((m) => {
      const f = path.join(migRoot, m, "migration.sql");
      return fs.existsSync(f) && fs.readFileSync(f, "utf8").includes("one_active_speaker_per_room");
    });
    if (!has) errors.push("Migrations exist but none contains one_active_speaker_per_room. Run `pnpm db:invariants` (creates a NEW migration).");
  }
}

// 12. package.json / pnpm workspace ---------------------------------------------
const pkg = JSON.parse(read("package.json") || "{}");
if (pkg.type !== "module") errors.push('Root package.json must declare "type": "module".');
for (const s of ["db:deploy", "db:init", "gate", "gate:quick", "test:integration"]) if (!pkg.scripts?.[s]) errors.push(`Root package.json must define script '${s}'.`);
if (!String(pkg.engines?.node || "").includes("24.11")) errors.push('engines.node must require ">=24.11.0" (first Node 24 LTS).');
if (!/^pnpm@1\d\./.test(pkg.packageManager || "")) errors.push('package.json "packageManager" must pin pnpm >= 10 (CI reads it).');
if (!/\^?~?7\.10\./.test(pkg.devDependencies?.prisma || "")) errors.push("Root prisma devDependency must stay on 7.10.x (npm `latest` is an 8.x release candidate).");
const ws = read("pnpm-workspace.yaml");
if (!/minimumReleaseAge:\s*\d+/.test(ws) || !/onlyBuiltDependencies:/.test(ws)) errors.push("pnpm-workspace.yaml must set minimumReleaseAge and onlyBuiltDependencies.");
if (/--frozen-lockfile\s*\|\|/.test(read(".github/workflows/ci.yml"))) errors.push("CI must not fall back from --frozen-lockfile.");
if (!/pnpm run gate/.test(read(".github/workflows/ci.yml"))) errors.push("CI must run the full `pnpm run gate` (including integration tests).");

// 13. Security contract: public room broadcast must NEVER expose the token ---------
const eventsTs = read("packages/contracts/src/events.ts");
const pubMatch = eventsTs.match(/SpeakerApprovedPublicPayloadSchema[\s\S]*?\}\);/);
if (!pubMatch) errors.push("events.ts must define SpeakerApprovedPublicPayloadSchema.");
else if (pubMatch[0].includes("livekitToken")) errors.push("SECURITY VIOLATION: SpeakerApprovedPublicPayloadSchema must NOT include livekitToken.");
if (!eventsTs.includes("SpeakerApprovedPrivatePayloadSchema")) errors.push("events.ts must define SpeakerApprovedPrivatePayloadSchema.");

// 14. .env.example ---------------------------------------------------------------
const envEx = read(".env.example");
for (const v of ["DATABASE_URL", "TEST_DATABASE_URL", "SESSION_JWT_SECRET", "INVITE_HMAC_SECRET", "LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "PUBLIC_APP_URL", "TRUST_PROXY"])
  if (!new RegExp(`^${v}=`, "m").test(envEx)) errors.push(`.env.example missing ${v}.`);
if (/NEXT_PUBLIC_|^VITE_.*(SECRET|KEY)/m.test(envEx)) errors.push(".env.example must not contain NEXT_PUBLIC_* or secret-bearing VITE_* vars.");

// 15. Docs hygiene -----------------------------------------------------------------
const docsDir = path.join(ROOT, "docs");
const historical = new Set(["CHANGELOG.md", "DECISION_LOG.md", "RESEARCH_AND_VERIFICATION.md", "AUDIT_REPORT_v1.3.md", "AUDIT_REPORT_v1.4.md"]);
const stale = [
  [/Next\.js/, "Next.js (replaced by Vite SPA, ADR-016)"], [/NEXT_PUBLIC/, "NEXT_PUBLIC"], [/\[roomId\]|\[code\]/, "Next-style [param] routes"],
  [/grantSpeakerPublish|createHostToken\b|createSpeakerToken\b/, "non-canonical MediaService method name"], [/actor_user_id/, "actor_user_id (use actor_type/actor_id)"],
  [/embed_invariants|embed-invariants/, "embed_invariants (ADR-018)"], [/24 KB/, "24 KB limit (real limit is 12,000 chars)"],
  [/\?t=[0-9a-f.]/, "invite token in a query string (ADR-025: use the #t= fragment)"], [/ack-live[^.\n]*dev fallback/i, "ack-live as a dev-only fallback (ADR-024: it is the primary path)"],
  [/revokeTokenTs\s*=\s*`?Date\.now\(\)`?\s*\*\*/, "revokeTokenTs = Date.now() (must be bigint SECONDS, ADR-023)"],
  [/one_queued_voice_request/, "one_queued_voice_request (renamed one_open_voice_request_per_participant)"],
];
const mdFiles = ["AGENTS.md", "README.md", "SECURITY.md", "ANTIGRAVITY_MASTER_PROMPT.md",
  ...listMd(".agents/rules").map((f) => `.agents/rules/${f}`), ...listMd(".agents/workflows").map((f) => `.agents/workflows/${f}`),
  ...listMd("docs").filter((f) => !historical.has(f)).map((f) => `docs/${f}`)];
for (const f of mdFiles) {
  const txt = read(f);
  for (const [re, label] of stale) if (re.test(txt)) errors.push(`${f}: stale reference — ${label}`);
}
// sequential H2 numbering
for (const entry of fs.readdirSync(docsDir).filter((e) => e.endsWith(".md"))) {
  const txt = fs.readFileSync(path.join(docsDir, entry), "utf8");
  const nums = [...txt.matchAll(/^## (\d+)\./gm)].map((m) => Number(m[1]));
  for (let i = 0; i < nums.length; i++) if (nums[i] !== i + 1) { errors.push(`docs/${entry}: non-sequential H2 numbering (found ## ${nums[i]}., expected ## ${i + 1}.)`); break; }
}
// canonical MediaService methods
const canon = new Set(["ensureRoom", "createHostReceiveToken", "createListenerReceiveToken", "createSpeakerPublishToken", "revokeSpeakerPublish", "removeParticipant", "closeRoom"]);
for (const f of mdFiles) for (const m of read(f).matchAll(/MediaService\.(\w+)\(/g)) if (!canon.has(m[1])) errors.push(`${f}: MediaService.${m[1]}() is not a canonical method.`);
// ticket references must exist in the plan
const plan = read("docs/DEVELOPMENT_PLAN.md");
const planIds = new Set([...plan.matchAll(/\*\*(T\d\.\d+)\*\*/g)].map((m) => m[1]));
for (const f of [...mdFiles, "docs/DEVELOPMENT_PLAN.md"]) for (const m of read(f).matchAll(/\bT(\d)\.(\d+)\b/g)) {
  const id = `T${m[1]}.${m[2]}`;
  if (!planIds.has(id)) errors.push(`${f}: references ${id}, which is not defined in docs/DEVELOPMENT_PLAN.md.`);
}
// referenced doc/config files must exist
for (const f of mdFiles) for (const m of read(f).matchAll(/`((?:docs|configs|scripts|database|packages|infrastructure)\/[A-Za-z0-9_./-]+\.(?:md|yaml|mjs|sql|prisma|ts))`/g))
  if (!/\*|<|:/.test(m[1]) && !exists(m[1]) && !/^(docs\/(OPERATIONS_RUNBOOK|AV_OPERATOR_CHECKLIST)|reports)/.test(m[1])) warnings.push(`${f}: references missing path ${m[1]}`);
// ADR numbering
const adrs = [...read("docs/DECISION_LOG.md").matchAll(/\*\*ADR-(\d+)\*\*/g)].map((m) => Number(m[1]));
adrs.forEach((n, i) => { if (n !== i + 1) errors.push(`DECISION_LOG.md: ADR numbering gap at ADR-${String(n).padStart(3, "0")}.`); });

// 16. Committed migrations must never drop the DB invariants (Prisma does not model partial indexes) ----
{
  const migRoot2 = path.join(ROOT, "database/prisma/migrations");
  if (fs.existsSync(migRoot2)) {
    for (const d of fs.readdirSync(migRoot2, { withFileTypes: true }).filter((e) => e.isDirectory())) {
      const f = path.join(migRoot2, d.name, "migration.sql");
      if (!fs.existsSync(f)) continue;
      const sql = fs.readFileSync(f, "utf8");
      if (/DROP\s+INDEX[^;]*(one_active_speaker_per_room|one_open_voice_request_per_participant)/i.test(sql))
        errors.push(`Migration ${d.name} drops a DB invariant index. Delete that statement (docs/DATABASE_SCHEMA.md §3.1).`);
    }
  }
}

if (warnings.length) { console.warn("WARNINGS:"); for (const w of new Set(warnings)) console.warn("  -", w); }
if (errors.length) {
  console.error("CONSISTENCY CHECK FAILED:");
  for (const e of errors) console.error("  -", e);
  process.exit(1);
}
console.log("MicRelay v1.4 consistency check PASSED (docs, configs, Prisma 7 rules, Antigravity files, tickets, and security contracts verified).");
