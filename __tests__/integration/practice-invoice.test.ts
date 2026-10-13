import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

// Sign-off checklist 5: "Practice invoice for a client with a CC: only I
// receive it. The client and their CC get nothing." Runs the real send route
// and the real email layer; only the mail transport is fake (audit CF-02).

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

/** Every message handed to the transport. Nothing leaves this test. */
const delivered: Array<Record<string, unknown>> = []
vi.mock('nodemailer', () => ({
  default: {
    createTransport: () => ({
      sendMail: async (message: Record<string, unknown>) => {
        delivered.push(message)
        return { messageId: `<practice-${delivered.length}@test>` }
      },
    }),
  },
}))

const emailConfig = {
  provider: 'gmail',
  gmailUser: 'invoices@example.test',
  gmailAppPassword: 'app-password',
  fromEmail: 'invoices@example.test',
  fromName: 'Clean Freaks',
  testEmail: 'josh@example.test',
  enableSending: true,
  allowRealClientEmails: false,
}
vi.mock('@/lib/email-settings', () => ({ getEmailConfig: async () => emailConfig }))
vi.mock('@/lib/invoice-guard', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, evaluateInvoiceForSend: async () => ({ matches: true, findings: [] }) }
})

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { POST as sendInvoice } from '@/app/api/invoices/[id]/send-email/route'

beforeEach(async () => {
  delivered.length = 0
  emailConfig.allowRealClientEmails = false
  await resetDb()
})
afterAll(async () => {
  await prisma.$disconnect()
})

async function draftForClientWithCc() {
  const client = await prisma.client.create({
    data: {
      name: 'A&B Development',
      billingType: 'FLAT_RATE',
      cleanerPayType: 'FLAT_RATE',
      invoicingEmail: 'billing@client.test',
      invoicingCcEmail: 'owner@client.test',
    },
  })
  return prisma.invoice.create({
    data: {
      clientId: client.id,
      invoiceNumber: `INV-PR-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      status: 'DRAFT',
      totalAmount: 2000,
      pdfUrl: 'https://example.test/invoice.pdf',
    },
  })
}

const send = (id: string, isTest: boolean) =>
  sendInvoice(
    new Request('http://test/send', {
      method: 'POST',
      body: JSON.stringify({
        to: ['billing@client.test'],
        cc: 'owner@client.test',
        subject: 'Invoice · A&B Development · October 2026',
        message: 'Thanks',
        isTest,
      }),
    }),
    { params: { id } },
  )

const addressed = (message: Record<string, unknown>) => JSON.stringify([message.to, message.cc, message.bcc])

describe('a practice invoice for a client with a CC', () => {
  it('reaches only the practice inbox, never the client or their CC', async () => {
    const invoice = await draftForClientWithCc()
    const res = await send(invoice.id, true)

    expect(res.status).toBe(200)
    expect(delivered).toHaveLength(1)
    expect(delivered[0].to).toBe('josh@example.test')
    expect(addressed(delivered[0])).not.toContain('client.test')
  })

  it('shows who the real email would go to, and stays a draft', async () => {
    const invoice = await draftForClientWithCc()
    const body = await (await send(invoice.id, true)).json()

    expect(String(delivered[0].subject)).toMatch(/^\[Practice\] /)
    expect(String(delivered[0].html)).toContain('billing@client.test')
    expect(String(delivered[0].html)).toContain('CC: owner@client.test')
    expect(body.testEmail).toBe('josh@example.test')
    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    expect(after.status).toBe('DRAFT')
    expect(after.dateSent).toBeNull()
  })

  it('stays practice-only even once real client emails are switched on', async () => {
    emailConfig.allowRealClientEmails = true
    const invoice = await draftForClientWithCc()
    await send(invoice.id, true)

    expect(delivered).toHaveLength(1)
    expect(addressed(delivered[0])).not.toContain('client.test')
  })
})

describe('a real send while client emails are off', () => {
  it('goes only to the practice inbox and the invoice stays a draft', async () => {
    const invoice = await draftForClientWithCc()
    const body = await (await send(invoice.id, false)).json()

    expect(body.isTest).toBe(true)
    expect(delivered).toHaveLength(1)
    expect(addressed(delivered[0])).not.toContain('client.test')
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe('DRAFT')
  })
})
