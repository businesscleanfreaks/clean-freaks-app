-- Run on the PRACTICE database right after it is filled from a backup of the
-- real data (scripts/refresh-practice-copy.ts). Nothing left in it can reach a
-- real client, cleaner or vendor, or log in to an outside account.
--
-- Every email address becomes a ".invalid" address, which can never be
-- delivered (RFC 2606), so even a mistaken real send goes nowhere. The app's
-- own logins (users) and the practice address in Settings · Email stay, so
-- Josh, Isabel and Grace can sign in and receive practice invoices.

UPDATE "clients" SET
  "communicationEmail" = CASE WHEN "communicationEmail" IS NULL THEN NULL ELSE 'client-' || left("id", 8) || '-contact@practice.invalid' END,
  "invoicingEmail"     = CASE WHEN "invoicingEmail"     IS NULL THEN NULL ELSE 'client-' || left("id", 8) || '-billing@practice.invalid' END,
  "invoicingCcEmail"   = CASE WHEN "invoicingCcEmail"   IS NULL THEN NULL ELSE 'client-' || left("id", 8) || '-cc@practice.invalid' END;

UPDATE "client_contacts"  SET "email" = 'contact-' || left("id", 8) || '@practice.invalid' WHERE "email" IS NOT NULL;
UPDATE "subcontractors"   SET "email" = 'cleaner-' || left("id", 8) || '@practice.invalid' WHERE "email" IS NOT NULL;
UPDATE "cleaner_contacts" SET "email" = 'cleaner-contact-' || left("id", 8) || '@practice.invalid' WHERE "email" IS NOT NULL;
UPDATE "vendors"          SET "email" = 'vendor-' || left("id", 8) || '@practice.invalid' WHERE "email" IS NOT NULL;
UPDATE "prospects"        SET "email" = 'prospect-' || left("id", 8) || '@practice.invalid' WHERE "email" IS NOT NULL;

-- No scheduled invoice sends or reminders carry a real address over.
UPDATE "invoices" SET "scheduledSendAt" = NULL, "scheduledPayload" = NULL WHERE "scheduledSendAt" IS NOT NULL;

-- Outside accounts: texting, AI, mailbox reading, QuickBooks, phone alerts.
DELETE FROM "quo_config";
DELETE FROM "ai_config";
DELETE FROM "quickbooks_config";
DELETE FROM "push_subscriptions";
DELETE FROM "email_messages";
DELETE FROM "email_accounts";

-- Sending stays on so practice invoices reach the practice address, but real
-- client emails, inbox reading and automatic payment matching are off. The
-- practice deployment also blocks real sends in code (lib/practice-copy.ts).
UPDATE "email_settings" SET
  "allowRealClientEmails" = false,
  "enableInboxSync" = false,
  "autoConfirmHighConfidencePayments" = false;
