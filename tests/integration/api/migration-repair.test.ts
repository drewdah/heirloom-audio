import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, mkdirSync, readdirSync, copyFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { PrismaClient } from "@prisma/client";

/**
 * Regression cover for the deploy that crash-looped on 2026-08-01.
 *
 * Migration folders were zero-padded (`0_init` → `00_init`) so they apply in
 * order on fresh databases. Any database migrated before that rename still
 * records the old names, so Prisma treats every padded folder as new and
 * re-runs it against tables that already exist. The first failure is recorded
 * and all later deploys abort with P3009.
 *
 * These tests rebuild that exact state and assert the repair recovers it.
 */

const REPO = process.cwd();
const PRISMA_BIN = join(REPO, "node_modules", ".bin", "prisma");
const REPAIR = join(REPO, "prisma", "repair-migration-names.mjs");

let workDir: string;

const run = (cmd: string, args: string[], dbUrl: string) =>
  execFileSync(cmd, args, {
    cwd: REPO,
    env: { ...process.env, DATABASE_URL: dbUrl },
    encoding: "utf8",
    stdio: "pipe",
  });

/** migrate deploy, returning ok=false instead of throwing so failures are assertable. */
function migrateDeploy(dbUrl: string): { ok: boolean; output: string } {
  try {
    return { ok: true, output: run(PRISMA_BIN, ["migrate", "deploy"], dbUrl) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

const repair = (dbUrl: string) => run("node", [REPAIR], dbUrl);

async function migrationRows(dbUrl: string) {
  const client = new PrismaClient({ datasources: { db: { url: dbUrl } } });
  try {
    return (await client.$queryRawUnsafe(
      `SELECT migration_name, finished_at IS NULL AS unfinished FROM _prisma_migrations ORDER BY migration_name`
    )) as { migration_name: string; unfinished: number }[];
  } finally {
    await client.$disconnect();
  }
}

/**
 * A database in the pre-rename state, schema and history both: migrations 0–8
 * applied under their legacy single-digit folder names, with no trace of 09+.
 *
 * Built by replaying the real migration SQL under the old names rather than by
 * rewinding history on a fully-migrated database — the schema has to genuinely
 * stop at 08, or the catch-up migrations would hit columns that already exist
 * and the fixture would fail for a reason production never would. The SQL files
 * were untouched by the rename, so copying them under legacy names is faithful.
 */
function buildLegacyDb(name: string): string {
  const legacyRoot = join(workDir, `${name}-migrations`);
  const migrationsDir = join(legacyRoot, "migrations");
  mkdirSync(migrationsDir, { recursive: true });

  const current = readdirSync(join(REPO, "prisma", "migrations"))
    .filter((d) => /^0[0-8]_/.test(d))
    .sort();
  for (const padded of current) {
    const legacy = padded.replace(/^0/, ""); // 00_init -> 0_init
    mkdirSync(join(migrationsDir, legacy), { recursive: true });
    copyFileSync(
      join(REPO, "prisma", "migrations", padded, "migration.sql"),
      join(migrationsDir, legacy, "migration.sql")
    );
  }
  copyFileSync(
    join(REPO, "prisma", "migrations", "migration_lock.toml"),
    join(migrationsDir, "migration_lock.toml")
  );
  const schemaPath = join(legacyRoot, "schema.prisma");
  copyFileSync(join(REPO, "prisma", "schema.prisma"), schemaPath);

  const dbUrl = `file:${join(workDir, name)}`;
  run(PRISMA_BIN, ["migrate", "deploy", `--schema=${schemaPath}`], dbUrl);
  return dbUrl;
}

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), "heirloom-migration-repair-"));
});
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe("migration history repair", () => {
  it("reproduces the failure: a pre-rename database blocks migrate deploy", async () => {
    const dbUrl = buildLegacyDb("blocked.db");

    const first = migrateDeploy(dbUrl);
    expect(first.ok).toBe(false);

    // Prisma re-ran 00_init against existing tables and recorded the failure.
    const rows = await migrationRows(dbUrl);
    expect(rows.find((r) => r.migration_name === "00_init")?.unfinished).toBeTruthy();

    // Every later attempt now aborts without applying anything.
    expect(migrateDeploy(dbUrl).output).toContain("P3009");
  });

  it("recovers that database: repair, then migrate deploy succeeds", async () => {
    const dbUrl = buildLegacyDb("recovered.db");
    migrateDeploy(dbUrl); // the failing deploy that poisons the history

    const log = repair(dbUrl);
    expect(log).toContain("cleared 1 unfinished migration row");
    expect(log).toContain("padded 9 legacy migration name");

    const after = migrateDeploy(dbUrl);
    expect(after.ok).toBe(true);

    // Only the genuinely-new migrations run; the legacy ones are recognised.
    for (const name of ["09_add_take_backup_status", "12_add_take_backup_started_at"]) {
      expect(after.output).toContain(`Applying migration \`${name}\``);
    }
    expect(after.output).not.toContain("Applying migration `00_init`");

    const rows = await migrationRows(dbUrl);
    expect(rows.every((r) => /^\d{2}_/.test(r.migration_name))).toBe(true);
    expect(rows.some((r) => r.unfinished)).toBe(false);
  });

  it("preserves existing rows through the repair and catch-up migrations", async () => {
    const dbUrl = buildLegacyDb("withdata.db");

    // Seeded with raw SQL, not the typed client: the generated client knows
    // about columns from migrations 09+ that this database does not have yet.
    const takeId = "take-precious";
    const seed = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    try {
      await seed.$executeRawUnsafe(
        `INSERT INTO User (id,email,name,createdAt,updatedAt)
         VALUES ('u1','dad@example.com','Dad',datetime('now'),datetime('now'))`
      );
      await seed.$executeRawUnsafe(
        `INSERT INTO Book (id,userId,title,author,language,status,version,exportStatus,createdAt,updatedAt)
         VALUES ('b1','u1','The Hobbit','Tolkien','en','IN_PROGRESS',1,'idle',datetime('now'),datetime('now'))`
      );
      await seed.$executeRawUnsafe(
        `INSERT INTO Chapter (id,bookId,"order",title,transcriptionStatus,processStatus,recordingComplete,createdAt,updatedAt)
         VALUES ('c1','b1',1,'An Unexpected Party','PENDING','done',1,datetime('now'),datetime('now'))`
      );
      await seed.$executeRawUnsafe(
        `INSERT INTO Take (id,chapterId,label,audioFileUrl,audioDriveId,fileOffset,isActive,recordedAt,createdAt)
         VALUES ('${takeId}','c1','Take 1','/takes/precious.webm','drive-abc',0,1,datetime('now'),datetime('now'))`
      );
    } finally {
      await seed.$disconnect();
    }

    migrateDeploy(dbUrl); // fails
    repair(dbUrl);
    expect(migrateDeploy(dbUrl).ok).toBe(true);

    const client = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    try {
      const take = await client.take.findUniqueOrThrow({
        where: { id: takeId },
        include: { chapter: { include: { book: true } } },
      });
      expect(take.audioFileUrl).toBe("/takes/precious.webm");
      expect(take.audioDriveId).toBe("drive-abc");
      expect(take.chapter.book.title).toBe("The Hobbit");
      // Migration 09 backfills anything already on Drive as backed up.
      expect(take.backupStatus).toBe("backed_up");
      expect(take.backupStartedAt).toBeNull();
    } finally {
      await client.$disconnect();
    }
  });

  it("is a no-op on an already-healthy database", async () => {
    const dbUrl = `file:${join(workDir, "healthy.db")}`;
    run(PRISMA_BIN, ["migrate", "deploy"], dbUrl);

    const before = await migrationRows(dbUrl);
    expect(repair(dbUrl)).toContain("already padded");
    expect(await migrationRows(dbUrl)).toEqual(before);
  });

  it("is a no-op on a brand-new database with no migration table", () => {
    const dbUrl = `file:${join(workDir, "brandnew.db")}`;
    expect(repair(dbUrl)).toContain("nothing to repair");
    expect(migrateDeploy(dbUrl).ok).toBe(true);
  });
});
