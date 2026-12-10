-- Week 3 item 3, money choices on one clean. Additive.
-- usualCleanerCut: taken off the usual cleaner's month on a flat-paid service,
--   for a substitute's clean (null = their share of the month) or a skipped one.
-- clientCredit: a skipped clean on a flat-billed service, credited on that
--   month's invoice.
ALTER TABLE "jobs" ADD COLUMN "usualCleanerCut" DOUBLE PRECISION;
ALTER TABLE "jobs" ADD COLUMN "clientCredit" DOUBLE PRECISION;
