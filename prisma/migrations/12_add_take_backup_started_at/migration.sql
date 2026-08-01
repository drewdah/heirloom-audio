-- When the current backup attempt claimed this take.
--
-- Lets a stranded 'uploading' take (server restarted mid-upload) be told apart
-- from one a live request is uploading right now, so the sweep can reclaim the
-- former without racing the latter.
ALTER TABLE "Take" ADD COLUMN "backupStartedAt" DATETIME;

-- Takes already sitting in 'uploading' predate this column, so nothing is
-- actively uploading them — stamp them as immediately reclaimable.
UPDATE "Take" SET "backupStartedAt" = '1970-01-01 00:00:00' WHERE "backupStatus" = 'uploading';
