import { mkdir, readdir, stat, unlink, readFile } from "fs/promises";
import { dirname, join, isAbsolute } from "path";
import { prisma } from "./prisma";
import { isDriveEnabled, uploadDbBackupToDrive } from "./google-drive";

/** How many local snapshots to retain before the oldest are pruned. */
export const DEFAULT_KEEP = 14;

/** Filename stamp: heirloom-YYYYMMDD-HHMMSS.db — lexicographic order is chronological. */
export function snapshotName(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `heirloom-${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}` +
    `-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}.db`
  );
}

/**
 * Absolute path of the SQLite file behind DATABASE_URL.
 *
 * Prisma resolves a relative `file:` URL against the schema directory, not the
 * process CWD, so `file:./dev.db` means `<root>/prisma/dev.db`.
 */
export function resolveDbPath(databaseUrl = process.env.DATABASE_URL ?? ""): string {
  if (!databaseUrl.startsWith("file:")) {
    throw new Error(`DATABASE_URL is not a SQLite file URL: ${databaseUrl || "(unset)"}`);
  }
  const raw = databaseUrl.slice("file:".length);
  return isAbsolute(raw) ? raw : join(process.cwd(), "prisma", raw);
}

/** Directory snapshots are written to: alongside the DB, in `backups/`. */
export function snapshotDir(dbPath: string): string {
  return join(dirname(dbPath), "backups");
}

/**
 * Write a consistent snapshot of the live database.
 *
 * `VACUUM INTO` is used rather than copying the file: it takes its own read
 * transaction, so the snapshot is guaranteed internally consistent even while
 * the app is mid-write. Copying the raw file can capture a torn state whose WAL
 * has already moved on.
 */
export async function createDbSnapshot(at: Date): Promise<{ path: string; sizeBytes: number }> {
  const dbPath = resolveDbPath();
  const dir = snapshotDir(dbPath);
  await mkdir(dir, { recursive: true });

  const path = join(dir, snapshotName(at));
  // Path is derived from our own env + a generated timestamp, never user input.
  await prisma.$executeRawUnsafe(`VACUUM INTO '${path.replace(/'/g, "''")}'`);

  const { size } = await stat(path);
  if (size === 0) {
    await unlink(path).catch(() => {});
    throw new Error(`DB snapshot came out empty: ${path}`);
  }
  return { path, sizeBytes: size };
}

/** Delete all but the newest `keep` snapshots. Returns how many were removed. */
export async function pruneSnapshots(dir: string, keep = DEFAULT_KEEP): Promise<number> {
  const names = (await readdir(dir).catch(() => [] as string[]))
    .filter((n) => /^heirloom-\d{8}-\d{6}\.db$/.test(n))
    .sort(); // chronological, oldest first

  const doomed = names.slice(0, Math.max(0, names.length - keep));
  for (const name of doomed) {
    await unlink(join(dir, name)).catch(() => {});
  }
  return doomed.length;
}

/**
 * The user whose Drive receives the off-site copy.
 *
 * The database holds every user's data, so it is only ever uploaded somewhere
 * unambiguous: the single Google-linked account, or the one named by
 * DB_BACKUP_DRIVE_EMAIL. With several accounts and no setting we return null
 * and skip rather than quietly placing everyone's data in one person's Drive.
 */
export async function resolveBackupDriveUser(): Promise<
  { userId: string; email: string } | { userId: null; reason: string }
> {
  const configured = process.env.DB_BACKUP_DRIVE_EMAIL?.trim();

  if (configured) {
    const user = await prisma.user.findUnique({ where: { email: configured } });
    if (!user) return { userId: null, reason: `DB_BACKUP_DRIVE_EMAIL '${configured}' matches no user` };
    return { userId: user.id, email: user.email };
  }

  const linked = await prisma.user.findMany({
    where: { accounts: { some: { provider: "google" } } },
    select: { id: true, email: true },
    orderBy: { createdAt: "asc" },
  });

  if (linked.length === 0) return { userId: null, reason: "no Google-linked user to upload to" };
  if (linked.length > 1)
    return { userId: null, reason: "multiple Google-linked users — set DB_BACKUP_DRIVE_EMAIL to choose one" };

  return { userId: linked[0].id, email: linked[0].email };
}

export interface DbBackupResult {
  snapshot: string;
  sizeBytes: number;
  pruned: number;
  offsite: { uploaded: boolean; driveFileId?: string; skipped?: string; error?: string };
}

/**
 * Take a snapshot, rotate old ones, and push a copy off-site to Drive.
 *
 * Off-site is the part that actually matters: local snapshots share a disk with
 * the database they protect, so they survive a bad migration but not the loss
 * of the droplet. A Drive failure is reported, not thrown — a local snapshot
 * that exists is still worth keeping.
 */
export async function runDbBackup(at = new Date(), keep = DEFAULT_KEEP): Promise<DbBackupResult> {
  const { path, sizeBytes } = await createDbSnapshot(at);
  const pruned = await pruneSnapshots(snapshotDir(resolveDbPath()), keep);

  if (!isDriveEnabled()) {
    return { snapshot: path, sizeBytes, pruned, offsite: { uploaded: false, skipped: "drive_disabled" } };
  }

  const target = await resolveBackupDriveUser();
  if (target.userId === null) {
    return { snapshot: path, sizeBytes, pruned, offsite: { uploaded: false, skipped: target.reason } };
  }

  try {
    const buffer = await readFile(path);
    const { fileId } = await uploadDbBackupToDrive(target.userId, buffer);
    return { snapshot: path, sizeBytes, pruned, offsite: { uploaded: true, driveFileId: fileId } };
  } catch (err) {
    return {
      snapshot: path,
      sizeBytes,
      pruned,
      offsite: { uploaded: false, error: err instanceof Error ? err.message : String(err) },
    };
  }
}
