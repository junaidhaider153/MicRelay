// Prisma 7+ configuration. Connection URL is read here (NOT in schema.prisma).
import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "database/prisma/schema.prisma",
  migrations: { path: "database/prisma/migrations" },
  datasource: { url: env("DATABASE_URL") },
});
