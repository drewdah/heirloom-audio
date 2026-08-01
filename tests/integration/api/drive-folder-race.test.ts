import { describe, it, expect, beforeEach, vi } from "vitest";
import { createTestUser, createTestBook } from "../../helpers/fixtures";

const FOLDER_MIME = "application/vnd.google-apps.folder";

interface FakeFile {
  id: string;
  name: string;
  parent: string;
  mimeType: string;
  createdTime: string;
  trashed?: boolean;
}

const drive = vi.hoisted(() => ({
  files: [] as FakeFile[],
  seq: 0,
  clock: 0,
  /** Runs just before each create lands, to simulate a competing writer. */
  onCreate: null as null | ((name: string, parent: string) => void),
  createCalls: [] as { name: string; parent: string }[],
  listQueries: [] as string[],
  deleted: [] as string[],
}));

vi.mock("googleapis", () => {
  // Every Drive call yields across a macrotask. Without this the real SQLite
  // latency ahead of each call can accidentally serialize concurrent callers,
  // so the suite would pass even with the locking removed. The delay guarantees
  // all racers observe "no such folder" before any of them creates one — the
  // interleaving that actually produced the duplicates in production.
  const yieldToPeers = () => new Promise((r) => setTimeout(r, 5));

  const unescapeQ = (s: string) => s.replace(/\\'/g, "'").replace(/\\\\/g, "\\");

  const parseQ = (q: string) => ({
    name: unescapeQ(/name='((?:\\.|[^'\\])*)'/.exec(q)?.[1] ?? ""),
    parent: /'([^']+)' in parents/.exec(q)?.[1] ?? "",
    foldersOnly: q.includes(`mimeType='${FOLDER_MIME}'`),
    filesOnly: q.includes(`mimeType!='${FOLDER_MIME}'`),
  });

  const add = (name: string, parent: string, mimeType: string): FakeFile => {
    const file: FakeFile = {
      id: `f${++drive.seq}`,
      name,
      parent,
      mimeType,
      createdTime: new Date(Date.UTC(2026, 0, 1) + drive.clock++ * 1000).toISOString(),
    };
    drive.files.push(file);
    return file;
  };

  const fake = {
    files: {
      list: async ({ q }: { q: string }) => {
        drive.listQueries.push(q);
        await yieldToPeers();
        const { name, parent, foldersOnly, filesOnly } = parseQ(q);
        const files = drive.files.filter(
          (f) =>
            !f.trashed &&
            f.name === name &&
            f.parent === parent &&
            (foldersOnly ? f.mimeType === FOLDER_MIME : true) &&
            (filesOnly ? f.mimeType !== FOLDER_MIME : true)
        );
        return { data: { files: files.map((f) => ({ id: f.id, createdTime: f.createdTime })) } };
      },
      create: async ({ requestBody }: { requestBody: { name: string; parents?: string[]; mimeType?: string } }) => {
        const parent = requestBody.parents?.[0] ?? "root";
        await yieldToPeers();
        drive.createCalls.push({ name: requestBody.name, parent });
        drive.onCreate?.(requestBody.name, parent);
        const file = add(requestBody.name, parent, requestBody.mimeType ?? "application/octet-stream");
        return { data: { id: file.id, size: "0", webViewLink: "" } };
      },
      delete: async ({ fileId }: { fileId: string }) => {
        drive.deleted.push(fileId);
        drive.files = drive.files.filter((f) => f.id !== fileId);
        return { data: {} };
      },
      get: async ({ fileId }: { fileId: string }) => {
        const f = drive.files.find((x) => x.id === fileId);
        if (!f) throw new Error("File not found");
        return { data: { id: f.id, trashed: false, size: "0" } };
      },
    },
    permissions: { create: async () => ({ data: {} }) },
  };

  class OAuth2 {
    setCredentials() {}
    on() {}
    async refreshAccessToken() {
      return { credentials: {} };
    }
  }

  return { google: { auth: { OAuth2 }, drive: () => fake } };
});

import { prisma } from "@/lib/prisma";
import { ensureBookFolder, escapeDriveQueryValue } from "@/lib/google-drive";

async function linkGoogleAccount(userId: string) {
  await prisma.account.create({
    data: {
      userId,
      type: "oauth",
      provider: "google",
      providerAccountId: `pa-${userId}`,
      refresh_token: "refresh-token",
      access_token: "access-token",
      expires_at: Math.floor(Date.now() / 1000) + 3600, // fresh, so no refresh path
    },
  });
}

let userId: string;
let bookId: string;

beforeEach(async () => {
  drive.files = [];
  drive.seq = 0;
  drive.clock = 0;
  drive.onCreate = null;
  drive.createCalls = [];
  drive.listQueries = [];
  drive.deleted = [];

  const u = await createTestUser();
  userId = u.id;
  await linkGoogleAccount(userId);
  const b = await createTestBook(userId);
  bookId = b.id;
});

const foldersNamed = (name: string) => drive.files.filter((f) => f.name === name && f.mimeType === FOLDER_MIME);

describe("Drive book folder creation is race-safe", () => {
  it("creates exactly one folder when concurrent callers race for the same book", async () => {
    // The real duplication: a take backup and a cover upload both fired in the
    // background from the same handler, both saw no folder, both created one.
    const [a, b, c] = await Promise.all([
      ensureBookFolder(userId, bookId),
      ensureBookFolder(userId, bookId),
      ensureBookFolder(userId, bookId),
    ]);

    const bookFolderName = `Test Book [${bookId.slice(-6).toUpperCase()}]`;

    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(foldersNamed("HeirloomAudio")).toHaveLength(1);
    expect(foldersNamed(bookFolderName)).toHaveLength(1);

    // Only ONE create is issued, rather than three creates followed by two
    // cleanups. This is the property that matters against real Drive, whose
    // list call lags behind create: the after-the-fact reconcile can miss a
    // twin it cannot see yet, so the races must not happen in the first place.
    expect(drive.createCalls.filter((c) => c.name === bookFolderName)).toHaveLength(1);
    expect(drive.createCalls.filter((c) => c.name === "HeirloomAudio")).toHaveLength(1);
    expect(drive.deleted).toHaveLength(0);

    const book = await prisma.book.findUnique({ where: { id: bookId } });
    expect(book?.driveFolderId).toBe(a);
  });

  it("keeps the oldest and deletes its own twin when another process wins the race", async () => {
    const bookFolderName = `Test Book [${bookId.slice(-6).toUpperCase()}]`;

    // Simulate a writer this process cannot see (a second replica): it lands an
    // older folder of the same name in the instant before our create returns.
    drive.onCreate = (name, parent) => {
      if (name !== bookFolderName) return;
      drive.onCreate = null;
      drive.files.push({
        id: "external-older",
        name,
        parent,
        mimeType: FOLDER_MIME,
        createdTime: new Date(Date.UTC(2020, 0, 1)).toISOString(), // older
      });
    };

    const folderId = await ensureBookFolder(userId, bookId);

    expect(folderId).toBe("external-older");
    expect(foldersNamed(bookFolderName)).toHaveLength(1);
    // The folder we created and lost with is cleaned up, not left orphaned.
    expect(drive.deleted).toHaveLength(1);
  });

  it("re-adopts an existing folder when the cached ID is lost (e.g. DB restored)", async () => {
    const first = await ensureBookFolder(userId, bookId);

    // Wipe the cached pointer, as a restore from an older DB snapshot would.
    await prisma.book.update({ where: { id: bookId }, data: { driveFolderId: null } });
    drive.createCalls = [];

    const second = await ensureBookFolder(userId, bookId);

    expect(second).toBe(first);
    expect(drive.createCalls).toHaveLength(0); // adopted, not duplicated
  });

  it("handles apostrophes in book titles without a malformed query", async () => {
    // "Tristan's Book" is a real title from the production Drive; an unescaped
    // apostrophe terminates the quoted literal and breaks the lookup.
    await prisma.book.update({ where: { id: bookId }, data: { title: "Tristan's Book" } });

    const first = await ensureBookFolder(userId, bookId);
    await prisma.book.update({ where: { id: bookId }, data: { driveFolderId: null } });
    const second = await ensureBookFolder(userId, bookId);

    expect(second).toBe(first);
    const nameQuery = drive.listQueries.find((q) => q.includes("Tristan"));
    expect(nameQuery).toContain("Tristan\\'s Book");
  });
});

describe("escapeDriveQueryValue", () => {
  it("escapes backslashes and single quotes", () => {
    expect(escapeDriveQueryValue("Tristan's Book")).toBe("Tristan\\'s Book");
    expect(escapeDriveQueryValue("back\\slash")).toBe("back\\\\slash");
    expect(escapeDriveQueryValue("plain")).toBe("plain");
  });
});
