-- Which monthly charges an invoice bills (audit #1). Additive only.
CREATE TABLE "invoice_coverage" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "scheduleId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoice_coverage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "invoice_coverage_invoiceId_scheduleId_month_kind_key" ON "invoice_coverage"("invoiceId", "scheduleId", "month", "kind");
CREATE INDEX "invoice_coverage_scheduleId_month_idx" ON "invoice_coverage"("scheduleId", "month");

ALTER TABLE "invoice_coverage" ADD CONSTRAINT "invoice_coverage_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
