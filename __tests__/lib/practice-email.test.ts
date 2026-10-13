import { describe, it, expect, vi, beforeEach } from "vitest"

// Sign-off checklist 5: "Practice invoice for a client with a CC: only I
// receive it. The client and their CC get nothing." (audit CF-02)

const sendMail = vi.fn(async (_message: Record<string, unknown>) => ({ messageId: "<practice@test>" }))
vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail }) },
}))

const config = {
  provider: "gmail",
  gmailUser: "invoices@example.test",
  gmailAppPassword: "app-password",
  fromEmail: "invoices@example.test",
  fromName: "Clean Freaks",
  testEmail: "josh@example.test",
  enableSending: true,
  allowRealClientEmails: false,
}
vi.mock("@/lib/email-settings", () => ({ getEmailConfig: async () => config }))

import { practiceMessage, sendEmail, sendTestEmail } from "@/lib/email"
import { realSendingEnabled } from "@/lib/email-send-outcome"

beforeEach(() => {
  sendMail.mockClear()
  config.enableSending = true
})

describe("practice invoices", () => {
  it("go only to the practice address, never to the client or their CC", async () => {
    const result = await sendTestEmail({
      subject: "Invoice · A&B Development · October 2026",
      html: "<p>Your invoice</p>",
      wouldGoTo: { to: ["billing@client.test"], cc: ["owner@client.test", "accounts@client.test"] },
    })

    expect(result.success).toBe(true)
    expect(sendMail).toHaveBeenCalledTimes(1)
    const sent = sendMail.mock.calls[0][0]
    expect(sent.to).toBe("josh@example.test")
    expect(sent.cc).toBeUndefined()
    expect(JSON.stringify([sent.to, sent.cc, sent.bcc])).not.toContain("client.test")
  })

  it("ignore a CC slipped in by a caller that bypasses the types", async () => {
    await sendTestEmail({
      subject: "Invoice",
      html: "<p>Your invoice</p>",
      cc: ["owner@client.test"],
      inReplyTo: "<thread@client.test>",
    } as unknown as Parameters<typeof sendTestEmail>[0])

    const sent = sendMail.mock.calls[0][0]
    expect(sent.to).toBe("josh@example.test")
    expect(sent.cc).toBeUndefined()
    expect(sent.inReplyTo).toBeUndefined()
  })

  it("show who the real email would go to, at the top of the copy", () => {
    const message = practiceMessage(
      {
        subject: "Invoice · Burbank Dance Academy",
        html: "<p>Your invoice</p>",
        wouldGoTo: { to: ["info@client.test"], cc: ["a&b@client.test"] },
      },
      "josh@example.test",
    )

    expect(message.subject).toBe("[Practice] Invoice · Burbank Dance Academy")
    expect(message.html).toContain("Practice copy, sent only to you.")
    expect(message.html).toContain("info@client.test")
    expect(message.html).toContain("CC: a&amp;b@client.test")
    expect(message.html.endsWith("<p>Your invoice</p>")).toBe(true)
  })

  it("are the only email the practice copy ever sends, whatever its settings say", async () => {
    process.env.NEXT_PUBLIC_PRACTICE_COPY = "true"
    config.allowRealClientEmails = true
    try {
      const real = await sendEmail({ to: "billing@client.test", subject: "Invoice", html: "<p>x</p>" })
      expect(real.warning).toBe("SENDING_DISABLED")
      expect(sendMail).not.toHaveBeenCalled()
      expect(realSendingEnabled(config)).toBe(false)

      await sendTestEmail({ subject: "Invoice", html: "<p>x</p>" })
      expect(sendMail).toHaveBeenCalledTimes(1)
      expect(sendMail.mock.calls[0][0].to).toBe("josh@example.test")
    } finally {
      delete process.env.NEXT_PUBLIC_PRACTICE_COPY
      config.allowRealClientEmails = false
    }
  })

  it("send nothing when sending is switched off in Settings", async () => {
    config.enableSending = false
    const result = await sendTestEmail({ subject: "Invoice", html: "<p>x</p>" })

    expect(result.warning).toBe("SENDING_DISABLED")
    expect(sendMail).not.toHaveBeenCalled()
  })
})
