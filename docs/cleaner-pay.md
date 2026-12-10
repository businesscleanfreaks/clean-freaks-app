# What a cleaner is owed

Every screen that shows cleaner pay uses this one definition: To-do, the
Cleaners page, each cleaner's page, the cleaner-invoice check, recording a
payment, and the Dashboard. The code is `lib/cleaner-pay.ts`, built on the
payment's own rules in `lib/payment-obligations.ts`.

## Per-clean work

- Each clean that happened pays its cleaner rate.
- A clean happened once its day has come in Los Angeles, unless it was cancelled.
- Add-ons the cleaner did on that clean are paid on top, including extra pay
  for one visit ("Pay Cleaner Extra").
- A cancelled clean pays nothing, except its cancellation fee, which is passed
  to the cleaner in full.

## Flat monthly pay

- A flat-paid service pays its month once, however many cleans it had.
- The month is the average of its cleans' rates. With one rate all month that
  is simply the rate. After a rate change, each clean counts at the rate it was
  done at (Josh's rule 13).
- A service split by a break or a change made going forward is still one month.
- A break takes its share off the month.
- A substitute is paid their own rate for each clean they covered. The usual
  cleaner's month goes down by their share of that clean, or by the amount
  entered under "Taken off their month".
- A skipped clean takes off what was entered under "Take off", or nothing.
- A month already paid owes nothing more.

## What the client's price does not change

- The client's price for a flat month is the latest price, for the whole month.
  That is the client side only; cleaner pay follows the rules above.
- A credit to the client for a skipped clean does not change cleaner pay.

## Before the app took over

Work before the billing start date (Settings) was paid outside the app and
owes nothing here.
