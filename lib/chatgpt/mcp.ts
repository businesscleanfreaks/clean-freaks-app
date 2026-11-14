/**
 * The ChatGPT connector speaks MCP (Model Context Protocol) over plain HTTP:
 * ChatGPT POSTs one JSON-RPC message and gets one JSON answer back. No
 * streaming is needed, because every answer is a single read.
 *
 * Kept apart from the route so it can be tested without a server.
 */
import { logger } from '../logger'
import { ReadOnlyViolation } from '../read-only-context'
import { ConnectorInputError } from './data'
import { TOOLS } from './tools'

export const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

interface RpcRequest { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
export type RpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string } }

const INSTRUCTIONS =
  'Read-only access to the Clean Freaks cleaning business app: the dashboard, the schedule, invoices, ' +
  'client payments, who owes us, cleaner pay and the client list. Money is in US dollars. ' +
  'Nothing can be changed through this connector: to change anything, use the app.'

function ok(id: RpcRequest['id'], result: unknown): RpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, result }
}
function fail(id: RpcRequest['id'], code: number, message: string): RpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

/** Answer one message. Returns null for a notification, which gets no answer. */
export async function handleMessage(msg: RpcRequest, origin: string): Promise<RpcResponse | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return fail(msg?.id, -32600, 'Not a JSON-RPC 2.0 request.')
  }
  const isNotification = msg.id === undefined
  if (isNotification) return null

  switch (msg.method) {
    case 'initialize': {
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : ''
      return ok(msg.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'clean-freaks', title: 'Clean Freaks (read only)', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return ok(msg.id, {})
    case 'tools/list':
      return ok(msg.id, {
        tools: TOOLS.map(t => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        })),
      })
    case 'tools/call': {
      const name = msg.params?.name
      const tool = TOOLS.find(t => t.name === name)
      if (!tool) return fail(msg.id, -32602, `There is no tool "${String(name)}".`)
      const args = (msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {}) as Record<string, unknown>
      try {
        const result = await tool.run(args, origin)
        return ok(msg.id, {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        })
      } catch (error) {
        const message =
          error instanceof ConnectorInputError ? error.message
          : error instanceof ReadOnlyViolation ? 'This connector is read only and cannot change anything. Use the app to make changes.'
          : 'Could not read that just now. Try again in a minute.'
        if (!(error instanceof ConnectorInputError)) {
          logger.error('[chatgpt] tool failed', { tool: tool.name, error: error instanceof Error ? error.message : String(error) })
        }
        return ok(msg.id, { content: [{ type: 'text', text: message }], isError: true })
      }
    }
    default:
      return fail(msg.id, -32601, `Method "${msg.method}" is not supported.`)
  }
}
