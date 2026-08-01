import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { writeFile, mkdir, rm } from "fs/promises";
import { join } from "path";
import { createTestUser, createTestBook, createTestChapter, createTestTake } from "../../helpers/fixtures";

const drive = vi.hoisted(() => ({
  upload: vi.fn(),
  /** Resolves the in-flight upload, so a race can be held open deliberately. */
  release: null as null | (() => void),
}));

vi.mock("@/lib/google-drive", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  uploadAudioToDrive: (...args: any[]) => drive.upload(...args),
  isDriveEnabled: () => true,
}));

import { prisma } from "@/lib/prisma";
import { backupTake } from "@/lib/take-backup";

const TAKE_DIR = join(process.cwd(), "public", "takes");
const LOCAL_FILE = join(TAKE_DIR, "test-take-abc123.webm");

let chapterId: string;

beforeAll(async () => {
  await mkdir(TAKE_DIR, { recursive: true });
  await writeFile(LOCAL_FILE, Buffer.from("audio-bytes"));
});
afterAll(async () => {
  await rm(LOCAL_FILE, { force: true });
});

beforeEach(async () => {
  drive.upload.mockReset();
  drive.release = null;
  const u = await createTestUser();
  const b = await createTestBook(u.id);
  const c = await createTestChapter(b.id);
  chapterId = c.id;
});

describe("backupTake claims a take before uploading", () => {
  it("uploads only once when two attempts race for the same take", async () => {
    // The sweep firing while a live retry is already in flight. Two uploads
    // would leave two Drive copies, the second orphaning the first by
    // overwriting audioDriveId.
    const held = new Promise<void>((resolve) => {
      drive.release = resolve;
    });
    drive.upload.mockImplementation(async () => {
      await held;
      return { fileId: "drive-1", webViewLink: "" };
    });

    const take = await createTestTake(chapterId, { backupStatus: "pending" });

    const first = backupTake(take.id);
    await new Promise((r) => setTimeout(r, 20)); // let the first claim the take
    const second = backupTake(take.id); // arrives while the claim is fresh

    await second; // returns immediately, declining the claim
    expect(drive.upload).toHaveBeenCalledTimes(1);

    drive.release!();
    await first;

    expect(drive.upload).toHaveBeenCalledTimes(1);
    const after = await prisma.take.findUnique({ where: { id: take.id } });
    expect(after?.backupStatus).toBe("backed_up");
    expect(after?.audioDriveId).toBe("drive-1");
    expect(after?.backupStartedAt).toBeNull(); // claim released on success
  });

  it("reclaims a take whose claim has gone stale", async () => {
    drive.upload.mockResolvedValue({ fileId: "drive-2", webViewLink: "" });

    const take = await createTestTake(chapterId, {
      backupStatus: "uploading",
      backupStartedAt: new Date(Date.now() - 60 * 60_000), // an hour ago
    });

    await backupTake(take.id);

    expect(drive.upload).toHaveBeenCalledTimes(1);
    const after = await prisma.take.findUnique({ where: { id: take.id } });
    expect(after?.backupStatus).toBe("backed_up");
  });

  it("leaves a freshly-claimed take alone", async () => {
    drive.upload.mockResolvedValue({ fileId: "drive-3", webViewLink: "" });

    const take = await createTestTake(chapterId, {
      backupStatus: "uploading",
      backupStartedAt: new Date(), // someone is uploading it right now
    });

    await backupTake(take.id);

    expect(drive.upload).not.toHaveBeenCalled();
    const after = await prisma.take.findUnique({ where: { id: take.id } });
    expect(after?.backupStatus).toBe("uploading");
  });

  it("releases the claim on failure so a retry need not wait out the window", async () => {
    drive.upload.mockRejectedValue(new Error("drive exploded"));

    const take = await createTestTake(chapterId, { backupStatus: "pending" });
    await backupTake(take.id, { maxAttempts: 1 });

    const after = await prisma.take.findUnique({ where: { id: take.id } });
    expect(after?.backupStatus).toBe("failed");
    expect(after?.backupError).toContain("drive exploded");
    expect(after?.backupStartedAt).toBeNull();

    // A retry proceeds immediately rather than being refused as "in flight".
    drive.upload.mockResolvedValue({ fileId: "drive-retry", webViewLink: "" });
    await backupTake(take.id);
    const retried = await prisma.take.findUnique({ where: { id: take.id } });
    expect(retried?.backupStatus).toBe("backed_up");
    expect(retried?.audioDriveId).toBe("drive-retry");
  });

  it("never re-uploads a take that already has a Drive copy", async () => {
    drive.upload.mockResolvedValue({ fileId: "should-not-happen", webViewLink: "" });

    const take = await createTestTake(chapterId, {
      backupStatus: "uploading",
      audioDriveId: "already-there",
      backupStartedAt: new Date(0), // stale claim, but the file exists
    });

    await backupTake(take.id);

    expect(drive.upload).not.toHaveBeenCalled();
    const after = await prisma.take.findUnique({ where: { id: take.id } });
    expect(after?.backupStatus).toBe("backed_up"); // reconciled, not re-sent
  });
});
