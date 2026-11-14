import { NextResponse } from 'next/server'
import { isConnectorKey, noteConnectorUse } from '@/lib/chatgpt/key'
import { handleMessage, type RpcResponse } from '@/lib/chatgpt/mcp'
import { logger } from '@/lib/logger'

/**
 * The ChatGPT connector (business rule 30, checklist 9).
 *
 * ChatGPT reaches this address, which ends in the connector key made in
 * Settings > ChatGPT. Everything it can do here only reads (lib/chatgpt/).
 * The key is checked on every message; a wrong or removed key gets 404, so
 * the address gives nothing away.
 */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const NOT_FOUND = () => new NextResponse('Not found', { status: 404 })

function originOf(request: Request): string {
  const url = new URL(request.url)
  const host = request.headers.get('x-forwarded-host') ?? url.host
  const proto = request.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '')
  return `${proto}://${host}`
}

export async function POST(request: Request, { params }: { params: { key: string } }) {
  if (!(await isConnectorKey(params.key))) return NOT_FOUND()

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Could not read the request.' } }, { status: 400 })
  }

  await noteConnectorUse()
  const origin = originOf(request)
  const messages = Array.isArray(body) ? body : [body]
  if (messages.length > 20) {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Too many messages at once.' } }, { status: 400 })
  }
  const answers: RpcResponse[] = []
  for (const m of messages) {
    const a = await handleMessage(m, origin)
    if (a) answers.push(a)
  }
  const tools = messages.filter(m => m?.method === 'tools/call').map(m => m?.params?.name)
  if (tools.length) logger.info('[chatgpt] read', { tools })

  // Only notifications: nothing to answer.
  if (!answers.length) return new NextResponse(null, { status: 202 })
  return NextResponse.json(Array.isArray(body) ? answers : answers[0], { headers: { 'Cache-Control': 'no-store' } })
}

// No server-to-ChatGPT stream: every answer comes back on its POST.
export async function GET(request: Request, { params }: { params: { key: string } }) {
  if (!(await isConnectorKey(params.key))) return NOT_FOUND()
  return new NextResponse('Method not allowed', { status: 405, headers: { Allow: 'POST' } })
}

// Nothing to close: each message stands alone.
export async function DELETE(request: Request, { params }: { params: { key: string } }) {
  if (!(await isConnectorKey(params.key))) return NOT_FOUND()
  return new NextResponse(null, { status: 405, headers: { Allow: 'POST' } })
}

