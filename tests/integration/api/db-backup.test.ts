import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, writeFile, readdir, rm, stat } from "fs/promises";
import { join } from "path";
import { createTestUser } from "../../helpers/fixtures";

const drive = vi.hoisted(() => ({ uploadDb: vi.fn() }));
vi.mock("@/lib/google-drive", () => ({
  isDriveEnabled: () => process.env.SKIP_DRIVE !== "true",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  uploadDbBackupToDrive: (...args: any[]) => drive.uploadDb(...args),
}));

import { prisma } from "@/lib/prisma";
import {
  resolveDbPath,
  snapshotDir,
  snapshotName,
  pruneSnapshots,
  createDbSnapshot,
  resolveBackupDriveUser,
  runDbBackup,
} from "@/lib/db-backup";

const BACKUP_DIR = snapshotDir(resolveDbPath());

const origEmail = process.env.DB_BACKUP_DRIVE_EMAIL;
const origSkip = process.env.SKIP_DRIVE;

beforeEach(async () => {
  drive.uploadDb.mockReset();
  drive.uploadDb.mockResolvedValue({ fileId: "drive-db-1" });
  await rm(BACKUP_DIR, { recursive: true, force: true });
  delete process.env.DB_BACKUP_DRIVE_EMAIL;
  delete process.env.SKIP_DRIVE;
});

afterEach(async () => {
  await rm(BACKUP_DIR, { recursive: true, force: true });
  if (origEmail === undefined) delete process.env.DB_BACKUP_DRIVE_EMAIL;
  else process.env.DB_BACKUP_DRIVE_EMAIL = origEmail;
  if (origSkip === undefined) delete process.env.SKIP_DRIVE;
  else process.env.SKIP_DRIVE = origSkip;
});

async function linkGoogleAccount(userId: string) {
  await prisma.account.create({
    data: {
      userId,
      type: "oauth",
      provider: "google",
      providerAccountId: `pa-${userId}`,
      refresh_token: "refresh-token",
    },
  });
}

describe("resolveDbPath", () => {
  it("keeps absolute file: URLs as-is", () => {
    expect(resolveDbPath("file:/data/db/heirloom.db")).toBe("/data/db/heirloom.db");
  });

  it("resolves relative URLs against prisma/, the way Prisma itself does", () => {
    // `file:./dev.db` means <root>/prisma/dev.db, NOT <cwd>/dev.db.
    expect(resolveDbPath("file:./dev.db")).toBe(join(process.cwd(), "prisma", "./dev.db"));
  });

  it("rejects a non-SQLite URL rather than backing up nothing", () => {
    expect(() => resolveDbPath("postgres://localhost/db")).toThrow(/not a SQLite file URL/);
    expect(() => resolveDbPath("")).toThrow(/unset/);
  });
});

describe("snapshotName", () => {
  it("sorts chronologically as a plain string", () => {
    const a = snapshotName(new Date(2026, 0, 2, 3, 4, 5));
    const b = snapshotName(new Date(2026, 10, 2, 3, 4, 5));
    expect(a).toBe("heirloom-20260102-030405.db");
    expect([b, a].sort()).toEqual([a, b]);
  });
});

describe("createDbSnapshot", () => {
  it("writes a non-empty consistent copy of the live database", async () => {
    // Something recognisable must survive into the snapshot.
    const user = await createTestUser({ email: "snapshot@example.com" });

    const { path, sizeBytes } = await createDbSnapshot(new Date(2026, 5, 1, 12, 0, 0));
    expect(path).toContain("heirloom-20260601-120000.db");
    expect(sizeBytes).toBeGreaterThan(0);
    expect((await stat(path)).size).toBe(sizeBytes);

    // Open the snapshot independently and confirm the row is really in it.
    const { PrismaClient } = await import("@prisma/client");
    const snap = new PrismaClient({ datasources: { db: { url: `file:${path}` } } });
    try {
      const found = await snap.user.findUnique({ where: { id: user.id } });
      expect(found?.email).toBe("snapshot@example.com");
    } finally {
      await snap.$disconnect();
    }
  });
});

describe("pruneSnapshots", () => {
  it("keeps the newest N and deletes the rest", async () => {
    await mkdir(BACKUP_DIR, { recursive: true });
    const names = [
      "heirloom-20260101-000000.db",
      "heirloom-20260102-000000.db",
      "heirloom-20260103-000000.db",
      "heirloom-20260104-000000.db",
    ];
    for (const n of names) await writeFile(join(BACKUP_DIR, n), "x");

    expect(await pruneSnapshots(BACKUP_DIR, 2)).toBe(2);
    expect((await readdir(BACKUP_DIR)).sort()).toEqual([
      "heirloom-20260103-000000.db",
      "heirloom-20260104-000000.db",
    ]);
  });

  it("ignores unrelated files in the directory", async () => {
    await mkdir(BACKUP_DIR, { recursive: true });
    await writeFile(join(BACKUP_DIR, "heirloom-20260101-000000.db"), "x");
    await writeFile(join(BACKUP_DIR, "notes.txt"), "keep me");

    await pruneSnapshots(BACKUP_DIR, 0);
    expect(await readdir(BACKUP_DIR)).toEqual(["notes.txt"]);
  });

  it("is a no-op on a directory that does not exist yet", async () => {
    expect(await pruneSnapshots(join(BACKUP_DIR, "nope"), 3)).toBe(0);
  });
});

describe("resolveBackupDriveUser", () => {
  it("picks the sole Google-linked account automatically", async () => {
    const u = await createTestUser({ email: "only@example.com" });
    await linkGoogleAccount(u.id);

    expect(await resolveBackupDriveUser()).toEqual({ userId: u.id, email: "only@example.com" });
  });

  it("refuses to guess when several accounts are linked", async () => {
    const a = await createTestUser({ email: "a@example.com", googleId: "g-a" });
    const b = await createTestUser({ email: "b@example.com", googleId: "g-b" });
    await linkGoogleAccount(a.id);
    await linkGoogleAccount(b.id);

    // The DB holds everyone's data — uploading it into one person's Drive by
    // guesswork would leak the others'.
    const result = await resolveBackupDriveUser();
    expect(result.userId).toBeNull();
    expect((result as { reason: string }).reason).toMatch(/DB_BACKUP_DRIVE_EMAIL/);
  });

  it("honours DB_BACKUP_DRIVE_EMAIL when set", async () => {
    const a = await createTestUser({ email: "a@example.com", googleId: "g-a" });
    const b = await createTestUser({ email: "b@example.com", googleId: "g-b" });
    await linkGoogleAccount(a.id);
    await linkGoogleAccount(b.id);
    process.env.DB_BACKUP_DRIVE_EMAIL = "b@example.com";

    expect(await resolveBackupDriveUser()).toEqual({ userId: b.id, email: "b@example.com" });
  });

  it("reports a configured email that matches no user", async () => {
    process.env.DB_BACKUP_DRIVE_EMAIL = "ghost@example.com";
    const result = await resolveBackupDriveUser();
    expect(result.userId).toBeNull();
    expect((result as { reason: string }).reason).toMatch(/matches no user/);
  });
});

describe("runDbBackup", () => {
  it("snapshots, rotates, and uploads off-site", async () => {
    const u = await createTestUser({ email: "owner@example.com" });
    await linkGoogleAccount(u.id);

    await mkdir(BACKUP_DIR, { recursive: true });
    await writeFile(join(BACKUP_DIR, "heirloom-20200101-000000.db"), "ancient");

    const result = await runDbBackup(new Date(2026, 5, 1, 12, 0, 0), 1);

    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(result.pruned).toBe(1); // the ancient one
    expect(result.offsite).toEqual({ uploaded: true, driveFileId: "drive-db-1" });
    expect(drive.uploadDb).toHaveBeenCalledWith(u.id, expect.any(Buffer));
  });

  it("keeps the local snapshot when the Drive upload fails", async () => {
    const u = await createTestUser({ email: "owner@example.com" });
    await linkGoogleAccount(u.id);
    drive.uploadDb.mockRejectedValue(new Error("drive down"));

    const result = await runDbBackup(new Date(2026, 5, 1, 12, 0, 0));

    // A local snapshot that exists is still worth having.
    expect(result.offsite).toEqual({ uploaded: false, error: "drive down" });
    expect((await stat(result.snapshot)).size).toBeGreaterThan(0);
  });

  it("skips the upload entirely when Drive is disabled", async () => {
    process.env.SKIP_DRIVE = "true";
    const result = await runDbBackup(new Date(2026, 5, 1, 12, 0, 0));

    expect(result.offsite).toEqual({ uploaded: false, skipped: "drive_disabled" });
    expect(drive.uploadDb).not.toHaveBeenCalled();
  });

  it("skips the upload when there is no Google-linked user", async () => {
    await createTestUser({ email: "nolink@example.com" });
    const result = await runDbBackup(new Date(2026, 5, 1, 12, 0, 0));

    expect(result.offsite.uploaded).toBe(false);
    expect(result.offsite.skipped).toMatch(/no Google-linked user/);
    expect(drive.uploadDb).not.toHaveBeenCalled();
  });
});

describe("POST /api/admin/db-backup", () => {
  const req = (headers: Record<string, string> = {}) =>
    new Request("http://localhost/api/admin/db-backup", { method: "POST", headers }) as never;

  const origSecret = process.env.SWEEP_SECRET;
  afterEach(() => {
    if (origSecret === undefined) delete process.env.SWEEP_SECRET;
    else process.env.SWEEP_SECRET = origSecret;
  });

  it("401s when SWEEP_SECRET is unset (endpoint disabled)", async () => {
    delete process.env.SWEEP_SECRET;
    const { POST } = await import("@/app/api/admin/db-backup/route");
    expect((await POST(req({ authorization: "Bearer anything" }))).status).toBe(401);
  });

  it("401s on a missing or wrong bearer token", async () => {
    process.env.SWEEP_SECRET = "s3cret";
    const { POST } = await import("@/app/api/admin/db-backup/route");
    expect((await POST(req())).status).toBe(401);
    expect((await POST(req({ authorization: "Bearer nope" }))).status).toBe(401);
  });

  it("runs the backup on a valid token", async () => {
    process.env.SWEEP_SECRET = "s3cret";
    process.env.SKIP_DRIVE = "true";
    const { POST } = await import("@/app/api/admin/db-backup/route");

    const res = await POST(req({ authorization: "Bearer s3cret" }));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.sizeBytes).toBeGreaterThan(0);
    expect(body.snapshot).toMatch(/heirloom-\d{8}-\d{6}\.db$/);
  });
});
