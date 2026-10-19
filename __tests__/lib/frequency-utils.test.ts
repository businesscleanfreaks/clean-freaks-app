import { describe, it, expect } from "vitest"
import { formatFrequency } from "@/lib/frequency-utils"

const fixed = (a: number, b: number) => JSON.stringify({ type: "FIXED_DATES", dates: [a, b] })

describe("formatFrequency: twice a month on fixed dates", () => {
  it("says 21st, not 21th", () => {
    expect(formatFrequency("2X_MONTHLY", undefined, fixed(7, 21))).toBe("2x Monthly: 7th & 21st")
  })

  it("handles the twenties, the teens and the 31st", () => {
    expect(formatFrequency("2X_MONTHLY", undefined, fixed(22, 23))).toBe("2x Monthly: 22nd & 23rd")
    expect(formatFrequency("2X_MONTHLY", undefined, fixed(11, 12))).toBe("2x Monthly: 11th & 12th")
    expect(formatFrequency("2X_MONTHLY", undefined, fixed(1, 31))).toBe("2x Monthly: 1st & 31st")
    expect(formatFrequency("2X_MONTHLY", undefined, fixed(13, 25))).toBe("2x Monthly: 13th & 25th")
  })
})
