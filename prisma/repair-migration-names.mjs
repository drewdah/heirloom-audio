/**
 * Reconcile `_prisma_migrations` with zero-padded migration folder names.
 *
 * Prisma identifies an applied migration by its folder name. Commit 9203c55
 * renamed every folder to a zero-padded form (`0_init` → `00_init`) so they
 * apply in lexicographic order on fresh databases. Any database migrated before
 * that rename still records the OLD names, so Prisma sees each padded folder as
 * a brand-new migration and re-runs it — `CREATE TABLE` against tables that
 * already exist. The first failure is recorded, and every subsequent deploy
 * then aborts with P3009 without applying anything.
 *
 * This repairs both halves of that state:
 *   1. Drops rows for migrations that never finished, so a recorded failure
 *      from a previous crash-looping deploy stops blocking new ones.
 *   2. Renames legacy single-digit names to their padded equivalents, so the
 *      migrations they represent are recognised as already applied.
 *
 * Idempotent and safe on a healthy database: nothing matches, nothing changes.
 * Runs before `migrate deploy` in docker-entrypoint.sh. Lives under prisma/
 * because that directory is already copied into the runtime image.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/** Migration file contents were untouched by the rename, so checksums still match. */
async function main() {
  const [table] = await prisma.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='_prisma_migrations'`
  );
  if (!table) {
    console.log("[repair-migrations] no _prisma_migrations table yet — fresh database, nothing to repair");
    return;
  }

  // A failed or interrupted migration has no finished_at. Leaving it in place
  // makes Prisma refuse every future deploy with P3009.
  const unfinished = await prisma.$queryRawUnsafe(
    `SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NULL`
  );
  if (unfinished.length) {
    await prisma.$executeRawUnsafe(`DELETE FROM _prisma_migrations WHERE finished_at IS NULL`);
    console.log(
      `[repair-migrations] cleared ${unfinished.length} unfinished migration row(s): ` +
        unfinished.map((r) => r.migration_name).join(", ")
    );
  }

  // GLOB '[0-9]_*' matches only single-digit prefixes, so already-padded names
  // ('00_init') and two-digit ones ('10_add_take_preview_status') are untouched.
  const legacy = await prisma.$queryRawUnsafe(
    `SELECT migration_name FROM _prisma_migrations WHERE migration_name GLOB '[0-9]_*'`
  );
  if (!legacy.length) {
    console.log("[repair-migrations] migration names already padded — nothing to repair");
    return;
  }

  const renamed = await prisma.$executeRawUnsafe(
    `UPDATE _prisma_migrations
        SET migration_name = '0' || migration_name
      WHERE migration_name GLOB '[0-9]_*'
        AND '0' || migration_name NOT IN (SELECT migration_name FROM _prisma_migrations)`
  );
  console.log(
    `[repair-migrations] padded ${renamed} legacy migration name(s): ` +
      legacy.map((r) => r.migration_name).join(", ")
  );
}

main()
  .catch((err) => {
    // Never block startup on the repair itself — `migrate deploy` runs next and
    // is the real gate. A failure here should be visible, not fatal.
    console.error("[repair-migrations] repair failed (continuing to migrate deploy):", err.message);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
