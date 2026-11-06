-- Week 2: pauses, breaks, stopping and restarting (Josh's checklist section 4).
-- Additive and nullable: existing schedules start with none, and the previous
-- app version ignores them.
--
-- endBeforePause      the end date the interval had before it was paused, so
--                     undoing the pause puts it back (null = no end date)
-- pauseResumeId       the interval a break's restart created, so undo can
--                     remove it and bring its skips and changes back
-- pauseRemovedVisits  visits inside the break that had one-off changes (a
--                     substitute, a moved time, a note), so undo restores them
-- pauseKind           BREAK (dates set, billed as chosen), PAUSE (open-ended:
--                     nothing billed or paid after it starts, even once a
--                     restart is set) or CLIENT_STOP (a PAUSE made by stopping
--                     the client; restarting the client restarts exactly these).
--                     Null on older pauses: read as BREAK with an end, else PAUSE.
-- pauseCleanerMode    flat-paid cleaner during a break: SAME (reduced the same
--                     way as the client's credit) or CUSTOM (by pauseCleanerAmount)
ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "endBeforePause" TIMESTAMP(3);
ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "pauseResumeId" TEXT;
ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "pauseRemovedVisits" JSONB;
ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "pauseKind" TEXT;
ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "pauseCleanerMode" TEXT;
ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "pauseCleanerAmount" DOUBLE PRECISION;
