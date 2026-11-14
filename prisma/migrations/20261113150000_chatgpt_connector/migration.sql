-- Week 2: the ChatGPT read-only connector (business rule 30, checklist 9).
-- The connection key is shown once when it is made; only its SHA-256
-- fingerprint is stored, so the key cannot be read back out of the database.
-- Additive.
ALTER TABLE "business_settings" ADD COLUMN IF NOT EXISTS "connectorKeyHash" TEXT;
ALTER TABLE "business_settings" ADD COLUMN IF NOT EXISTS "connectorKeyCreatedAt" TIMESTAMP(3);
ALTER TABLE "business_settings" ADD COLUMN IF NOT EXISTS "connectorLastUsedAt" TIMESTAMP(3);
