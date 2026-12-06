-- Audit, Dec 5: failed sign-in counts move from server memory to the
-- database, so every server instance shares them (lib/login-rate-limit.ts).
-- Additive.
CREATE TABLE IF NOT EXISTS "login_attempts" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "lastAttempt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "login_attempts_pkey" PRIMARY KEY ("key")
);
