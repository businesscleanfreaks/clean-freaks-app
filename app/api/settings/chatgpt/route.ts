import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth'
import { handleApiError } from '@/lib/api-error-handler'
import { connectorStatus, createConnectorKey, removeConnectorKey } from '@/lib/chatgpt/key'
import { logger } from '@/lib/logger'

/**
 * Settings > ChatGPT: turn the read-only connector on (make its address),
 * make a new address (the old one stops working), or turn it off.
 */
export const dynamic = 'force-dynamic'

function originOf(request: Request): string {
  const url = new URL(request.url)
  const host = request.headers.get('x-forwarded-host') ?? url.host
  const proto = request.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '')
  return `${proto}://${host}`
}

export async function GET() {
  try {
    await requireAuth()
    return NextResponse.json(await connectorStatus())
  } catch (error) {
    return handleApiError(error, 'Failed to load the ChatGPT connection')
  }
}

/** Make the address. It is returned this once and never stored. */
export async function POST(request: Request) {
  try {
    const user = await requireAuth()
    const key = await createConnectorKey()
    logger.info('[chatgpt] connector address made', { by: user.email })
    return NextResponse.json({ ...(await connectorStatus()), address: `${originOf(request)}/api/mcp/${key}` }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    return handleApiError(error, 'Failed to make the ChatGPT address')
  }
}

export async function DELETE() {
  try {
    const user = await requireAuth()
    await removeConnectorKey()
    logger.info('[chatgpt] connector turned off', { by: user.email })
    return NextResponse.json(await connectorStatus())
  } catch (error) {
    return handleApiError(error, 'Failed to turn off the ChatGPT connection')
  }
}
