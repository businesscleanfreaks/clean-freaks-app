-- Week 2: the Google Calendar check (business rules 27 and 28). Additive.
-- googleCalendarIcsUrl   the calendar's secret iCal address, encrypted
--                        (lib/crypto.ts); read only to compare, never written to
-- googleCalendarAliases  {"<event place, normalised>": "<locationId>"}: titles
--                        Isabel told the app which place they are
ALTER TABLE "business_settings" ADD COLUMN IF NOT EXISTS "googleCalendarIcsUrl" TEXT;
ALTER TABLE "business_settings" ADD COLUMN IF NOT EXISTS "googleCalendarAliases" JSONB;
