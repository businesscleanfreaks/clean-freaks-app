-- A substitute's clean on a flat-paid service: a custom amount off the usual
-- cleaner's month (null = their share of the month). Additive.
ALTER TABLE "jobs" ADD COLUMN "usualCleanerCut" DOUBLE PRECISION;
