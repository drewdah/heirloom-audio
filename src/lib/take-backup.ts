import { prisma } from "@/lib/prisma";
import { uploadAudioToDrive, isDriveEnabled } from "@/lib/google-drive";
import { readFile } from "fs/promises";
import { join } from "path";

const MIME_BY_EXT: Record<string, string> = {
  webm: "audio/webm",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
};

export interface BackupOptions {
  /** Number of upload attempts before giving up. */
  maxAttempts?: number;
  /** Base delay between retries (grows linearly per attempt). */
  delayMs?: number;
  /**
   * How long an in-flight attempt may hold its claim before another caller may
   * reclaim it. Comfortably longer than a real upload (a few MB, up to three
   * attempts with backoff), short enough that a crash heals within an hour.
   */
  staleClaimMs?: number;
}

export const DEFAULT_STALE_CLAIM_MS = 15 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Back up a take's ORIGINAL recording to Google Drive, tracking progress on the
 * take row (backupStatus: pending → uploading → backed_up | failed).
 *
 * Idempotent: a take that already has a Drive file is left as backed_up and not
 * re-uploaded. Safe to call on create and again from the retry endpoint. Errors
 * are recorded on the take (backupError) rather than thrown, so callers can run
 * it fire-and-forget without unhandled rejections.
 */
export async function backupTake(takeId: string, opts: BackupOptions = {}): Promise<void> {
  // Drive disabled (SKIP_DRIVE) — skip cleanly without churning status or
  // burning retry attempts against a Drive we know we can't reach.
  if (!isDriveEnabled()) return;

  const maxAttempts = opts.maxAttempts ?? 3;
  const delayMs = opts.delayMs ?? 1000;
  const staleClaimMs = opts.staleClaimMs ?? DEFAULT_STALE_CLAIM_MS;

  const take = await prisma.take.findUnique({
    where: { id: takeId },
    include: { chapter: { include: { book: true } } },
  });
  if (!take) return;

  // Already backed up — reconcile status and stop (idempotent).
  if (take.audioDriveId) {
    if (take.backupStatus !== "backed_up") {
      await prisma.take.update({
        where: { id: takeId },
        data: { backupStatus: "backed_up", backupError: null, backupStartedAt: null },
      });
    }
    return;
  }

  if (!take.audioFileUrl) {
    await prisma.take.update({
      where: { id: takeId },
      data: {
        backupStatus: "failed",
        backupError: "No local file to back up",
        backupStartedAt: null,
      },
    });
    return;
  }

  const ext = take.audioFileUrl.split(".").pop()?.toLowerCase() || "webm";
  const mimeType = MIME_BY_EXT[ext] ?? "application/octet-stream";
  const localPath = join(process.cwd(), "public", take.audioFileUrl.replace(/^\//, ""));

  // Read the original off disk. If it's missing, this is a restore concern
  // (tracked separately) — record the failure so it's visible and retryable.
  let buffer: Buffer;
  try {
    buffer = await readFile(localPath);
  } catch (err) {
    await prisma.take.update({
      where: { id: takeId },
      data: {
        backupStatus: "failed",
        backupError: `Local file unavailable: ${errMessage(err)}`,
        backupStartedAt: null,
      },
    });
    return;
  }

  // Human-friendly, stable Drive filename: <order>-<slug>-take<n>.<ext>
  const takeNumber = await prisma.take.count({
    where: { chapterId: take.chapterId, createdAt: { lte: take.createdAt } },
  });
  const orderStr = String(take.chapter.order).padStart(2, "0");
  const slug = take.chapter.title.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 30);
  const driveName = `${orderStr}-${slug}-take${takeNumber}.${ext}`;

  // Claim the take atomically before uploading. `updateMany` with the guard in
  // the WHERE clause is a compare-and-swap: exactly one caller can transition a
  // take into 'uploading', so the sweep firing while a live retry is in flight
  // can't produce two Drive copies (the second of which would orphan the first
  // by overwriting audioDriveId). A claim older than staleClaimMs is treated as
  // abandoned — that's what lets a take stranded by a restart be picked back up.
  const claimedAt = new Date();
  const staleCutoff = new Date(claimedAt.getTime() - staleClaimMs);
  const claim = await prisma.take.updateMany({
    where: {
      id: takeId,
      audioDriveId: null,
      OR: [
        { backupStatus: { not: "uploading" } },
        { backupStartedAt: null },
        { backupStartedAt: { lt: staleCutoff } },
      ],
    },
    data: { backupStatus: "uploading", backupStartedAt: claimedAt },
  });
  if (claim.count === 0) return; // another attempt holds the claim

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { fileId } = await uploadAudioToDrive(
        take.chapter.book.userId,
        take.chapter.bookId,
        driveName,
        buffer,
        mimeType
      );
      await prisma.take.update({
        where: { id: takeId },
        data: {
          audioDriveId: fileId,
          backupStatus: "backed_up",
          backupError: null,
          backupStartedAt: null,
        },
      });
      return;
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) await sleep(delayMs * attempt);
    }
  }

  // Release the claim alongside the failure so a retry isn't made to wait out
  // the staleness window.
  await prisma.take.update({
    where: { id: takeId },
    data: {
      backupStatus: "failed",
      backupError: errMessage(lastError),
      backupStartedAt: null,
    },
  });
}

/**
 * Fire-and-forget backup: runs in the background and never rejects, so request
 * handlers can trigger it without awaiting or risking an unhandled rejection.
 */
export function backupTakeInBackground(takeId: string, opts?: BackupOptions): void {
  void backupTake(takeId, opts).catch((err) =>
    console.error(`[take-backup] unexpected error for ${takeId}:`, err)
  );
}
