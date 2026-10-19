/**
 * The address an email actually goes out from.
 *
 * Pure, so the compose window shows the same address sending uses. It used to
 * read only the From field and warn "No send address set" while invoices went
 * out from the Gmail login.
 */
export function sendingFromAddress(config: {
  provider?: string | null
  fromEmail?: string | null
  gmailUser?: string | null
}): string | null {
  const from = config.fromEmail?.trim()
  if (from) return from
  // Resend refuses to send without an explicit From on its verified domain.
  if (config.provider === 'resend') return null
  const user = config.gmailUser?.trim()
  if (!user) return null
  // The legacy admin@ login sends as the invoices@ alias.
  return user === 'admin@thecleanfreaks.co' ? 'invoices@thecleanfreaks.co' : user
}
