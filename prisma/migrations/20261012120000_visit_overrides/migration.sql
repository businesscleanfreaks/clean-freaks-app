-- Which schedule facts a visit holds on its own because someone changed that
-- one visit ("date", "time", "cleaner", "clientRate", "cleanerRate"). Schedule
-- edits keep these instead of rebuilding the visit (audit CF-03). Additive:
-- existing visits start with none, and the previous app version ignores it.
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "overrides" TEXT[] DEFAULT ARRAY[]::TEXT[];
