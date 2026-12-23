import { beforeAll } from "vitest";
import { applyD1Migrations, env } from "cloudflare:test";

const rawMigrations = import.meta.glob<string>("../migrations/*.sql", {
  eager: true,
  query: "?raw",
  import: "default",
});
const migrations = Object.entries(rawMigrations).map(([path, sql]) => ({
  name: path.split("/").at(-1)!.replace(/\.sql$/, ""),
  queries: sql.split(";").map((statement) => statement.trim()).filter(Boolean),
}));

beforeAll(async () => {
  await applyD1Migrations(env.DB, migrations);
});
