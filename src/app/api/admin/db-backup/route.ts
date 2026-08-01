import { NextRequest, NextResponse } from "next/server";
import { runDbBackup, DEFAULT_KEEP } from "@/lib/db-backup";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/admin/db-backup — snapshot the database, rotate, copy off-site.
 *
 * The SQLite file is the only thing tying Drive's audio files back to books,
 * chapters, trim points and region offsets. The audio survives a lost droplet
 * because it is backed up to Drive; without this, the structure around it does
 * not. Meant to be hit by cron alongside the backup sweep.
 *
 * Auth: Bearer <SWEEP_SECRET> — the same secret as the sweep, so operators have
 * one value to manage. If it is unset the endpoint is disabled (401).
 *
 * Example cron (daily at 04:00):
 *   0 4 * * * curl -fsS -X POST http://localhost:3000/api/admin/db-backup \
 *     -H "Authorization: Bearer $SWEEP_SECRET" >/dev/null 2>&1
 */
export async function POST(req: NextRequest) {
  const secret = process.env.SWEEP_SECRET;
  if (!secret) return NextResponse.json({ error: "Backup disabled (no SWEEP_SECRET)" }, { status: 401 });
  if (req.headers.get("authorization") !== `Bearer ${secret}`)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const keepParam = Number(new URL(req.url).searchParams.get("keep"));
  const keep = Number.isFinite(keepParam) && keepParam > 0 ? Math.floor(keepParam) : DEFAULT_KEEP;

  try {
    const result = await runDbBackup(new Date(), keep);
    if (result.offsite.error) {
      console.error("[db-backup] off-site upload failed:", result.offsite.error);
    }
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[db-backup] snapshot failed:", message);
    return NextResponse.json({ error: "backup_failed", message }, { status: 500 });
  }
}
