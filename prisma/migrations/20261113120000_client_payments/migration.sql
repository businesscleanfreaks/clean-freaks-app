-- Week 2: client payments (business rules 23 and 24, checklist 6).
-- Each real payment is its own row, applied to one or more invoices. What an
-- invoice still owes is its total less what has been applied to it.
--   client_payments.amount         the money that arrived
--   client_payments.fee            taken out before it arrived (QuickBooks...):
--                                  counts toward the invoice, recorded as our cost
--   client_payment_applications    how much of a payment went to which invoice
--                                  (amount = money, fee = fee counted as paid)
-- Additive: new tables only.
CREATE TABLE IF NOT EXISTS "client_payments" (
  "id" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "fee" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "receivedAt" TIMESTAMP(3) NOT NULL,
  "method" TEXT NOT NULL,
  "reference" TEXT,
  "notes" TEXT,
  "source" TEXT NOT NULL DEFAULT 'RECORDED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "client_payments_pkey" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS "client_payment_applications" (
  "id" TEXT NOT NULL,
  "paymentId" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "fee" DOUBLE PRECISION NOT NULL DEFAULT 0,
  CONSTRAINT "client_payment_applications_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "client_payments_clientId_idx" ON "client_payments"("clientId");
CREATE INDEX IF NOT EXISTS "client_payments_receivedAt_idx" ON "client_payments"("receivedAt");
CREATE INDEX IF NOT EXISTS "client_payment_applications_invoiceId_idx" ON "client_payment_applications"("invoiceId");
CREATE UNIQUE INDEX IF NOT EXISTS "client_payment_applications_paymentId_invoiceId_key" ON "client_payment_applications"("paymentId", "invoiceId");
DO $$ BEGIN
  ALTER TABLE "client_payments" ADD CONSTRAINT "client_payments_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "client_payment_applications" ADD CONSTRAINT "client_payment_applications_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "client_payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "client_payment_applications" ADD CONSTRAINT "client_payment_applications_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
