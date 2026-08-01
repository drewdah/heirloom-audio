import { google } from "googleapis";
import { Readable } from "stream";
import { prisma } from "./prisma";
import { withLock } from "./async-lock";

const FOLDER_MIME = "application/vnd.google-apps.folder";

type Drive = Awaited<ReturnType<typeof getDriveClient>>;

/**
 * Whether Google Drive I/O is enabled. Set SKIP_DRIVE=true (e.g. in CI / local
 * dev without Google credentials) to genuinely disable all Drive reads/writes —
 * every Drive call funnels through getDriveClient, so gating here disables the lot.
 */
export function isDriveEnabled(): boolean {
  return process.env.SKIP_DRIVE !== "true";
}

/** Get an authenticated Drive client, proactively refreshing the token if needed */
export async function getDriveClient(userId: string) {
  if (!isDriveEnabled()) throw new Error("Google Drive is disabled (SKIP_DRIVE=true)");

  const account = await prisma.account.findFirst({
    where: { userId, provider: "google" },
  });

  if (!account) throw new Error("No Google account linked. Please sign out and sign in again.");
  if (!account.refresh_token) throw new Error("No refresh token stored. Please sign out, then sign in again to re-grant Drive access.");

  const oauth2 = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID!,
    process.env.GOOGLE_CLIENT_SECRET!
  );

  oauth2.setCredentials({
    access_token:  account.access_token ?? undefined,
    refresh_token: account.refresh_token,
    expiry_date:   account.expires_at ? account.expires_at * 1000 : undefined,
  });

  // Proactively refresh if token is expired or expiring within 60 seconds
  const expiresAt = account.expires_at ? account.expires_at * 1000 : 0;
  const isExpired = expiresAt < Date.now() + 60_000;

  if (isExpired) {
    try {
      const { credentials } = await oauth2.refreshAccessToken();
      oauth2.setCredentials(credentials);
      // Persist the new token
      await prisma.account.update({
        where: { id: account.id },
        data: {
          access_token: credentials.access_token ?? account.access_token,
          expires_at:   credentials.expiry_date
            ? Math.floor(credentials.expiry_date / 1000)
            : account.expires_at,
        },
      });
    } catch {
      throw new Error("Google Drive token expired and could not be refreshed. Please sign out and sign in again.");
    }
  }

  // Also persist any future token refreshes that happen during API calls
  oauth2.on("tokens", async (tokens) => {
    await prisma.account.update({
      where: { id: account.id },
      data: {
        access_token: tokens.access_token ?? account.access_token,
        expires_at:   tokens.expiry_date
          ? Math.floor(tokens.expiry_date / 1000)
          : account.expires_at,
      },
    }).catch(() => {});
  });

  return google.drive({ version: "v3", auth: oauth2 });
}

/**
 * Escape a value for interpolation into a Drive `q` query string.
 *
 * Book titles routinely contain apostrophes ("Tristan's Book"), which would
 * otherwise terminate the quoted literal and produce a malformed query.
 */
export function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Folders under `parentId` named exactly `name`, oldest first.
 *
 * The sort is deterministic (createdTime, then id) so that every racing caller
 * independently agrees on which duplicate is canonical.
 */
async function listFoldersByName(drive: Drive, parentId: string, name: string) {
  const res = await drive.files.list({
    q:
      `name='${escapeDriveQueryValue(name)}' and mimeType='${FOLDER_MIME}' ` +
      `and trashed=false and '${parentId}' in parents`,
    fields: "files(id,createdTime)",
  });
  return (res.data.files ?? [])
    .slice()
    .sort(
      (a, b) =>
        (a.createdTime ?? "").localeCompare(b.createdTime ?? "") ||
        (a.id ?? "").localeCompare(b.id ?? "")
    );
}

/** Non-folder files under `parentId` named exactly `name`. */
async function listFilesByName(drive: Drive, parentId: string, name: string) {
  const res = await drive.files.list({
    q:
      `name='${escapeDriveQueryValue(name)}' and mimeType!='${FOLDER_MIME}' ` +
      `and trashed=false and '${parentId}' in parents`,
    fields: "files(id)",
  });
  return res.data.files ?? [];
}

/**
 * Resolve the single folder named `name` under `parentId`, creating it if absent.
 *
 * Check-then-create is a race, and it has already duplicated folders in real
 * Drives (two same-named book folders created ~20ms apart, with the cover in
 * one and chapters/ in the other). Two layers close it:
 *
 *  1. `withLock` serializes callers inside this process — the case that
 *     actually happens, since a take backup and a cover upload are both fired
 *     in the background from the same request handler.
 *  2. After creating we re-list and keep the OLDEST match, deleting the folder
 *     we just made if someone else won. That covers races this process cannot
 *     see, and the folder we delete is one we created moments ago and never
 *     wrote to, so nothing can be lost with it.
 */
async function ensureFolder(drive: Drive, parentId: string, name: string): Promise<string> {
  return withLock(`drive-folder:${parentId}:${name}`, async () => {
    const existing = await listFoldersByName(drive, parentId, name);
    if (existing.length) return existing[0].id!;

    const created = await drive.files.create({
      requestBody: { name, mimeType: FOLDER_MIME, parents: [parentId] },
      fields: "id",
    });
    const createdId = created.data.id!;

    const after = await listFoldersByName(drive, parentId, name);
    const canonical = after[0]?.id ?? createdId;
    if (canonical !== createdId) {
      await drive.files.delete({ fileId: createdId }).catch(() => {});
    }
    return canonical;
  });
}

/** Ensure HeirloomAudio root folder exists in the user's Drive, return its ID */
export async function ensureRootFolder(userId: string): Promise<string> {
  return withLock(`drive-root:${userId}`, async () => {
    // Re-read inside the lock: a caller queued ahead of us may have just
    // created and cached the folder.
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (user?.driveRootFolderId) return user.driveRootFolderId;

    const drive = await getDriveClient(userId);
    const folderId = await ensureFolder(drive, "root", "HeirloomAudio");

    await prisma.user.update({ where: { id: userId }, data: { driveRootFolderId: folderId } });
    return folderId;
  });
}

/** Verify a Drive folder ID still exists, return true if it does */
async function driveItemExists(drive: Drive, fileId: string): Promise<boolean> {
  try {
    await drive.files.get({ fileId, fields: "id,trashed" });
    return true;
  } catch {
    return false;
  }
}

/** Ensure a book folder exists inside the root folder, return its ID */
export async function ensureBookFolder(userId: string, bookId: string): Promise<string> {
  return withLock(`drive-book:${bookId}`, async () => {
    const book = await prisma.book.findUnique({ where: { id: bookId } });
    if (!book) throw new Error("Book not found");

    const drive = await getDriveClient(userId);

    // Verify cached folder still exists in Drive before trusting it
    if (book.driveFolderId && (await driveItemExists(drive, book.driveFolderId))) {
      return book.driveFolderId;
    }

    // Folder missing or deleted — clear the cached ID and recreate
    if (book.driveFolderId) {
      await prisma.book.update({ where: { id: bookId }, data: { driveFolderId: null } });
    }

    const rootFolderId = await ensureRootFolder(userId);

    // Include short ID in folder name to handle duplicate book titles. Looking
    // the name up before creating also re-adopts the existing folder when the
    // DB has lost the cached ID (e.g. restored from a backup) instead of
    // stranding the book's files in an abandoned twin.
    const shortId = bookId.slice(-6).toUpperCase();
    const folderId = await ensureFolder(drive, rootFolderId, `${book.title} [${shortId}]`);

    await prisma.book.update({ where: { id: bookId }, data: { driveFolderId: folderId } });
    return folderId;
  });
}

/** Ensure chapters subfolder exists inside a book folder, return its ID */
export async function ensureChaptersFolder(userId: string, bookId: string): Promise<string> {
  const bookFolderId = await ensureBookFolder(userId, bookId);
  const drive = await getDriveClient(userId);
  return ensureFolder(drive, bookFolderId, "chapters");
}

/** Upload audio buffer to Drive, return { fileId, webViewLink } */
export async function uploadAudioToDrive(
  userId: string,
  bookId: string,
  fileName: string,
  buffer: Buffer,
  mimeType: string
): Promise<{ fileId: string; webViewLink: string }> {
  const chaptersFolderId = await ensureChaptersFolder(userId, bookId);
  const drive = await getDriveClient(userId);

  const res = await drive.files.create({
    requestBody: { name: fileName, parents: [chaptersFolderId] },
    media: { mimeType, body: Readable.from(buffer) },
    fields: "id,webViewLink,size",
  });
  const fileId = res.data.id!;

  await verifyUploadedSize(drive, fileId, fileName, buffer.length, res.data.size);

  await drive.permissions.create({
    fileId,
    requestBody: { role: "reader", type: "anyone" },
  });

  return {
    fileId,
    webViewLink: res.data.webViewLink ?? "",
  };
}

/** True if a Drive-reported size (string | number | null) matches the expected byte count. */
export function sizeMatches(expected: number, reported: string | number | null | undefined): boolean {
  if (reported == null) return false;
  return Number(reported) === expected;
}

/**
 * Confirm a freshly-uploaded Drive file is complete before it is trusted.
 *
 * Drive's reported size must match the bytes we sent. On mismatch the partial
 * file is removed and we throw, so the caller retries rather than recording a
 * truncated upload as good. `reportedSize` is the size returned by the create
 * call when available; otherwise it is fetched.
 */
async function verifyUploadedSize(
  drive: Drive,
  fileId: string,
  fileName: string,
  expectedBytes: number,
  reportedSize: string | number | null | undefined
): Promise<void> {
  const size = reportedSize ?? (await drive.files.get({ fileId, fields: "size" })).data.size;
  if (sizeMatches(expectedBytes, size)) return;

  await drive.files.delete({ fileId }).catch(() => {});
  throw new Error(
    `Drive upload size mismatch for ${fileName}: expected ${expectedBytes} bytes, Drive reported ${size ?? "none"}`
  );
}

/** Upload cover image to Drive book folder */
export async function uploadCoverToDrive(
  userId: string,
  bookId: string,
  buffer: Buffer,
  mimeType: string
): Promise<{ fileId: string; webContentLink: string }> {
  const bookFolderId = await ensureBookFolder(userId, bookId);
  const drive = await getDriveClient(userId);

  const book = await prisma.book.findUnique({ where: { id: bookId } });
  if (book?.coverDriveId) {
    await drive.files.delete({ fileId: book.coverDriveId }).catch(() => {});
  }

  const res = await drive.files.create({
    requestBody: { name: "cover.jpg", parents: [bookFolderId] },
    media: { mimeType, body: Readable.from(buffer) },
    fields: "id,webContentLink",
  });

  await drive.permissions.create({
    fileId: res.data.id!,
    requestBody: { role: "reader", type: "anyone" },
  });

  const directUrl = `https://drive.google.com/uc?id=${res.data.id}&export=view`;
  return { fileId: res.data.id!, webContentLink: directUrl };
}

/** Upload the finished M4B export to an "exports" subfolder in the book's Drive folder */
export async function uploadExportToDrive(
  userId: string,
  bookId: string,
  fileName: string,
  buffer: Buffer,
): Promise<{ fileId: string }> {
  const bookFolderId = await ensureBookFolder(userId, bookId);
  const drive = await getDriveClient(userId);
  const exportsFolderId = await ensureFolder(drive, bookFolderId, "exports");

  const res = await drive.files.create({
    requestBody: { name: fileName, parents: [exportsFolderId] },
    media: { mimeType: "audio/mp4", body: Readable.from(buffer) },
    fields: "id,size",
  });
  const fileId = res.data.id!;

  await verifyUploadedSize(drive, fileId, fileName, buffer.length, res.data.size);

  return { fileId };
}

/** Upload a processed take WAV to a "processed" subfolder in the book's chapters Drive folder */
export async function uploadProcessedTakeToDrive(
  userId: string,
  bookId: string,
  fileName: string,
  buffer: Buffer,
): Promise<{ fileId: string }> {
  const chaptersFolderId = await ensureChaptersFolder(userId, bookId);
  const drive = await getDriveClient(userId);
  const processedFolderId = await ensureFolder(drive, chaptersFolderId, "processed");

  const res = await drive.files.create({
    requestBody: { name: fileName, parents: [processedFolderId] },
    media: { mimeType: "audio/wav", body: Readable.from(buffer) },
    fields: "id,size",
  });
  const fileId = res.data.id!;

  await verifyUploadedSize(drive, fileId, fileName, buffer.length, res.data.size);

  // Re-processing a chapter regenerates this file under the same name, so drop
  // the superseded copies now that the replacement is uploaded and verified.
  // Done in this order so there is never a moment with no processed copy.
  for (const stale of await listFilesByName(drive, processedFolderId, fileName)) {
    if (stale.id && stale.id !== fileId) {
      await drive.files.delete({ fileId: stale.id }).catch(() => {});
    }
  }

  return { fileId };
}

/**
 * Upload a database snapshot to the HeirloomAudio root folder, off-site.
 *
 * Kept under one stable name so Drive holds the latest snapshot rather than an
 * ever-growing pile: the previous copy is removed only after the new one is
 * uploaded and size-verified, so there is never a window with no off-site copy.
 * Deliberately NOT shared publicly, unlike the audio files.
 */
export async function uploadDbBackupToDrive(
  userId: string,
  buffer: Buffer,
  fileName = "heirloom-db-backup.db"
): Promise<{ fileId: string }> {
  const rootFolderId = await ensureRootFolder(userId);
  const drive = await getDriveClient(userId);

  const res = await drive.files.create({
    requestBody: { name: fileName, parents: [rootFolderId] },
    media: { mimeType: "application/x-sqlite3", body: Readable.from(buffer) },
    fields: "id,size",
  });
  const fileId = res.data.id!;

  await verifyUploadedSize(drive, fileId, fileName, buffer.length, res.data.size);

  for (const stale of await listFilesByName(drive, rootFolderId, fileName)) {
    if (stale.id && stale.id !== fileId) {
      await drive.files.delete({ fileId: stale.id }).catch(() => {});
    }
  }

  return { fileId };
}

/** Rename a book's Drive folder to match a new book title (non-fatal) */
export async function renameBookFolder(userId: string, bookId: string, newTitle: string): Promise<void> {
  const book = await prisma.book.findUnique({ where: { id: bookId } });
  if (!book?.driveFolderId) return;
  const drive = await getDriveClient(userId);
  const shortId = bookId.slice(-6).toUpperCase();
  await drive.files.update({
    fileId: book.driveFolderId,
    requestBody: { name: `${newTitle} [${shortId}]` },
  }).catch(() => {});
}

/** Download a Drive file's raw bytes by id — used to restore a lost local original. */
export async function downloadDriveFile(userId: string, fileId: string): Promise<Buffer> {
  const drive = await getDriveClient(userId);
  const res = await drive.files.get(
    { fileId, alt: "media" },
    { responseType: "arraybuffer" }
  );
  return Buffer.from(res.data as ArrayBuffer);
}

/** Delete a file from Drive (silently ignores errors) */
export async function deleteDriveFile(userId: string, fileId: string): Promise<void> {
  const drive = await getDriveClient(userId).catch(() => null);
  if (drive) await drive.files.delete({ fileId }).catch(() => {});
}

/** Direct download URL for an audio file */
export function getAudioStreamUrl(fileId: string): string {
  return `https://drive.google.com/uc?id=${fileId}&export=download`;
}
