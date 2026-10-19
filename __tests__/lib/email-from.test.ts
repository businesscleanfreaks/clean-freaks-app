import { describe, it, expect } from "vitest"
import { sendingFromAddress } from "@/lib/email-from"

describe("sendingFromAddress", () => {
  it("uses the From field when it is set", () => {
    expect(sendingFromAddress({ provider: "gmail", fromEmail: "billing@example.test", gmailUser: "login@example.test" }))
      .toBe("billing@example.test")
  })

  it("falls back to the Gmail login, as sending does", () => {
    expect(sendingFromAddress({ provider: "gmail", fromEmail: null, gmailUser: "login@example.test" })).toBe("login@example.test")
    expect(sendingFromAddress({ provider: "gmail", fromEmail: "", gmailUser: "admin@thecleanfreaks.co" })).toBe("invoices@thecleanfreaks.co")
  })

  it("has no address when nothing is set, or Resend has no From", () => {
    expect(sendingFromAddress({ provider: "gmail", fromEmail: null, gmailUser: null })).toBeNull()
    expect(sendingFromAddress({ provider: "resend", fromEmail: null, gmailUser: "login@example.test" })).toBeNull()
  })
})
