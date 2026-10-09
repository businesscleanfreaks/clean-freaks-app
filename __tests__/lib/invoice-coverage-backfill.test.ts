import { describe, expect, it } from "vitest"
import { monthlyLineLocation } from "@/lib/invoice-coverage-backfill"

describe("reading the location from a flat month's line", () => {
  it("reads both the current and the older line styles", () => {
    expect(monthlyLineLocation("Monthly Cleaning — Hillhurst Building — Aug 1 – Aug 31, 2026")).toBe("Hillhurst Building")
    expect(monthlyLineLocation("Monthly Cleaning - Willowcrest School - May 1 - May 31, 2026")).toBe("Willowcrest School")
    expect(monthlyLineLocation("Monthly Cleaning — clark — Jun 4 – Jun 30, 2026")).toBe("clark")
  })

  it("keeps a location name that itself contains a dash", () => {
    expect(monthlyLineLocation("Monthly Cleaning - Souzi Zerounian - Home - Jun 1 - Jun 30, 2026")).toBe("Souzi Zerounian - Home")
  })

  it("ignores lines that are not a flat month", () => {
    expect(monthlyLineLocation("Cleaning Services — Burbank Dance Academy — Jun 1")).toBeNull()
    expect(monthlyLineLocation("Tets (recurring)")).toBeNull()
    expect(monthlyLineLocation("Proration credit — 1 missed clean (clark)")).toBeNull()
  })
})
