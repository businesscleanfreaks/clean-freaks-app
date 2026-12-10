import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { sendEmail, sendTestEmail } from '@/lib/email'
import { getEmailConfig } from '@/lib/email-settings'
import {
  classifySendResult,
  heldReason,
  marksInvoiceSent,
  realSendingEnabled,
  threadableMessageId,
} from '@/lib/email-send-outcome'
import { generateInvoiceEmail } from '@/lib/email-templates'
import { formatCurrency } from '@/lib/utils'
import { format } from 'date-fns'
import { emailInvoiceSchema, formatZodErrors } from '@/lib/validations'
import { logger } from '@/lib/logger'
import { generateInvoiceToken } from '@/lib/invoice-tokens'
import { getBaseUrl } from '@/lib/url'
import { evaluateInvoiceForSend } from '@/lib/invoice-guard'
import { requireAuth } from '@/lib/auth'
import { handleApiError } from '@/lib/api-error-handler'
import { invoiceSendRefusal } from '@/lib/invoice-sendable'

export const dynamic = 'force-dynamic'
export const revalidate = 0

function splitEmailList(value: string | string[] | undefined) {
  if (!value) return []
  const values = Array.isArray(value) ? value : value.split(/[;,]/)
  return values.map((item) => item.trim()).filter(Boolean)
}

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> | { id: string } }
) {
  try {
    await requireAuth()

    const resolvedParams = await Promise.resolve(params)
    const body = await request.json()

    // Validate request body with Zod
    const validationResult = emailInvoiceSchema.safeParse(body)
    if (!validationResult.success) {
      const errors = formatZodErrors(validationResult.error)
      return NextResponse.json(
        { error: errors[0] || 'Invalid request data', errors },
        { status: 400 }
      )
    }

    const { to, subject, message, cc, isTest, showPaymentOptions } = validationResult.data

    // Normalize recipients to arrays for consistent handling
    const toRecipients = Array.isArray(to) ? to : [to]
    const ccRecipients = splitEmailList(cc)
    const invalidCc = ccRecipients.find((email) => !isValidEmail(email))
    if (invalidCc) {
      return NextResponse.json(
        { error: `Invalid CC email address: ${invalidCc}` },
        { status: 400 }
      )
    }

    // CRITICAL SAFETY CHECK: force test mode when real sending is off.
    //
    // Read from getEmailConfig(), NOT the environment. The env flags and the
    // EmailSettings row that Settings → Email writes are two different answers
    // to the same question: with the env flags on and sending paused in the
    // UI, this route used to take the real path, `sendEmail` quietly held the
    // message, and the invoice was stamped SENT with nothing delivered.
    const emailConfig = await getEmailConfig()
    const realSendingOn = realSendingEnabled(emailConfig)

    let isActuallyTest = isTest
    if (!realSendingOn) {
      isActuallyTest = true
      logger.warn('[SAFETY] Real client emails are off - forcing test mode. Turn them on in Settings → Email.')
    }

    // Get invoice with all necessary data
    const invoice = await prisma.invoice.findUnique({
      where: { id: resolvedParams.id },
      include: {
        client: true,
        lineItems: true,
      },
    })

    if (!invoice) {
      return NextResponse.json(
        { error: 'Invoice not found' },
        { status: 404 }
      )
    }

    // An invoice must be in a state that can be sent. This was not checked at
    // all: the workspace creates a VOID preview, finalizes it to DRAFT, then
    // sends · and the finalize response was never checked, so a failed
    // finalize meant a VOID invoice was emailed to the client and stamped
    // SENT while its cleans stayed billable. Nothing stopped a second send of
    // an already-sent invoice either. See lib/invoice-sendable.ts.
    const sendRefusal = invoiceSendRefusal({
      status: invoice.status,
      confirmResend: body?.confirmResend === true,
    })
    if (sendRefusal) {
      return NextResponse.json(
        { code: sendRefusal.code, error: sendRefusal.message, confirmable: sendRefusal.confirmable },
        { status: 409 },
      )
    }

    // Pre-send guard: a real send must still match the schedule, or be confirmed.
    if (!isActuallyTest && body?.confirmMismatch !== true) {
      const guard = await evaluateInvoiceForSend(resolvedParams.id)
      if (!guard.matches) {
        return NextResponse.json(
          {
            error: 'This invoice no longer matches the schedule. Review and confirm before sending.',
            code: 'INVOICE_MISMATCH',
            findings: guard.findings,
          },
          { status: 409 }
        )
      }
    }

    // Ensure PDF exists and is hosted
    if (!invoice.pdfUrl) {
      return NextResponse.json(
        { error: 'Invoice PDF not generated. Please generate PDF first.' },
        { status: 400 }
      )
    }

    // Generate secure token for public invoice viewing
    const token = generateInvoiceToken(invoice.id)
    const baseUrl = getBaseUrl()
    const publicInvoiceUrl = `${baseUrl}/view-invoice/${token}`
    // The PDF goes with the email, as Josh's own invoices do; the link stays
    // too. A PDF that can't be fetched never stops the invoice going out.
    const attachments = await invoicePdfAttachment(
      `${baseUrl}/api/invoices/${invoice.id}/generate-pdf?token=${encodeURIComponent(token)}`,
      invoice.invoiceNumber,
    )

    // Update invoice showPaymentOptions if provided
    const finalShowPaymentOptions = showPaymentOptions !== undefined ? showPaymentOptions : (invoice.showPaymentOptions ?? true)
    if (showPaymentOptions !== undefined && showPaymentOptions !== invoice.showPaymentOptions) {
      await prisma.invoice.update({
        where: { id: resolvedParams.id },
        data: { showPaymentOptions: showPaymentOptions },
      })
    }

    // Generate email HTML
    const emailHtml = generateInvoiceEmail({
      clientName: invoice.client.name,
      invoiceNumber: invoice.invoiceNumber,
      totalAmount: formatCurrency(invoice.totalAmount),
      dueDate: invoice.dateDue ? format(new Date(invoice.dateDue), 'MMMM d, yyyy') : null,
      invoiceUrl: publicInvoiceUrl,
      customMessage: message || undefined,
      showPaymentOptions: finalShowPaymentOptions,
    })

    // Send email (test or real) - use isActuallyTest for safety
    let result: { success: boolean; messageId?: string; error?: string; warning?: string }

    if (isActuallyTest) {
      try {
        // Practice copy: only the practice inbox gets it. The client and their
        // CC are listed on the copy, never addressed (audit CF-02).
        result = await sendTestEmail({
          subject,
          html: emailHtml,
          attachments,
          wouldGoTo: { to: toRecipients, cc: ccRecipients },
        })
      } catch {
        // If test email fails (e.g., no TEST_EMAIL configured), simulate success
        // so the invoice workflow (DRAFT → SENT → PAID) can still be tested
        logger.warn('[EMAIL] Test email config missing — simulating successful send')
        result = { success: true, messageId: 'simulated-' + Date.now(), warning: 'SENDING_DISABLED' }
      }
    } else {
      // Credentials come from the same config, so a Resend setup is not asked
      // for Gmail environment variables it will never use.
      const missingCredentials =
        emailConfig.provider === 'resend'
          ? !emailConfig.resendApiKey
          : !emailConfig.gmailUser || !emailConfig.gmailAppPassword
      if (missingCredentials) {
        logger.error('[EMAIL] Missing credentials for real invoice send', {
          provider: emailConfig.provider,
        })
        return NextResponse.json(
          { error: `Email was not sent because ${emailConfig.provider === 'resend' ? 'the Resend API key is' : 'Gmail/SMTP credentials are'} not configured. Invoice remains a draft.` },
          { status: 500 }
        )
      }
      result = await sendEmail({
        to: toRecipients,
        subject,
        html: emailHtml,
        cc: ccRecipients.length > 0 ? ccRecipients : undefined,
        attachments,
      })
    }

    if (!result.success) {
      return NextResponse.json(
        { error: result.error || 'Failed to send email' },
        { status: 500 }
      )
    }

    // Only mark the invoice SENT when a message really went out.
    //
    // `result.success` is not that question: a held send reports success so the
    // workflow can be exercised in test mode. Asking the outcome instead is
    // what stops an invoice leaving the queue without the client being emailed.
    const outcome = classifySendResult(result)
    if (!isActuallyTest && marksInvoiceSent(outcome)) {
      await prisma.invoice.update({
        where: { id: resolvedParams.id },
        data: {
          dateSent: new Date(),
          sentTo: toRecipients.join(', '),
          emailSubject: subject,
          emailBody: message,
          status: 'SENT',
          // Kept so a later reminder can reply into this same thread. Every
          // "not really sending" path has its own placeholder id and only one
          // of them used to be stripped here.
          emailMessageId: threadableMessageId(result.messageId),
        },
      })
    }

    return NextResponse.json({
      success: true,
      messageId: result.messageId,
      isTest: isActuallyTest,
      // So the compose window can say the invoice is still a draft and why,
      // rather than reporting a send that did not happen.
      outcome,
      heldReason: outcome === 'HELD' ? heldReason(emailConfig) : undefined,
      safetyMode: !realSendingOn ? 'FORCED_TEST' : 'NORMAL',
      warning: result.warning || undefined,
      // The address Settings → Email actually sends practice copies to, not
      // the environment fallback, so the toast names the real inbox.
      testEmail: isActuallyTest ? emailConfig.testEmail || undefined : undefined,
    })
  } catch (error) {
    logger.error('Error sending invoice email:', error)
    if (error instanceof Error && error.message === 'Unauthorized') {
      return handleApiError(error, 'Failed to send invoice email')
    }
    const message = error instanceof Error ? error.message : 'Failed to send invoice email'
    return NextResponse.json(
      { error: `Email was not sent. Invoice remains a draft. ${message}` },
      { status: 500 }
    )
  }
}

/** The invoice PDF as an email attachment, or nothing if it can't be fetched. */
async function invoicePdfAttachment(url: string, invoiceNumber: string) {
  try {
    const res = await fetch(url)
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('pdf')) {
      logger.warn('[EMAIL] Invoice PDF not attached', { status: res.status })
      return undefined
    }
    return [{ filename: `Invoice ${invoiceNumber}.pdf`, content: Buffer.from(await res.arrayBuffer()) }]
  } catch (error) {
    logger.warn('[EMAIL] Invoice PDF not attached', error)
    return undefined
  }
}
