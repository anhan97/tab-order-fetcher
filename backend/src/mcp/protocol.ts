/**
 * Minimal MCP server over Streamable HTTP, stateless, tools only.
 *
 * Every POST carries one JSON-RPC message (or a batch) and gets a plain
 * application/json answer: no session id, no SSE stream (GET answers 405,
 * which the spec allows). That covers initialize / ping / tools/list /
 * tools/call — all a read-only metrics server needs — without pulling the
 * SDK and its express 5 / hono / zod 3.25 dependency tree into the backend.
 *
 * Pure: the HTTP layer (routes/mcp.routes.ts) passes the parsed body in and
 * writes { status, body } back out.
 */
import type { ZodType } from 'zod';

/** Newest first; an unknown requested version gets the first. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

export interface McpTool<Ctx> {
  name: string;
  title: string;
  description: string;
  /** JSON Schema for the arguments, as listed to the client. */
  inputSchema: Record<string, unknown>;
  /** Validates the arguments; a failure goes back to the model as a tool error. */
  args: ZodType<any>;
  run(args: any, ctx: Ctx): Promise<unknown>;
}

/** A failure the model should read and act on (bad store, range too long…). */
export class ToolError extends Error {}

export interface ServerInfo {
  name: string;
  version: string;
  instructions?: string;
}

type JsonRpcId = string | number | null;

const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: '2.0', id, result });

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

const toolText = (text: string, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

async function callTool<Ctx>(tools: McpTool<Ctx>[], params: any, ctx: Ctx, id: JsonRpcId) {
  const name = isObject(params) ? params.name : undefined;
  const tool = tools.find(t => t.name === name);
  if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(name)}`);

  const parsed = tool.args.safeParse(isObject(params.arguments) ? params.arguments : {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => `${i.path.join('.') || '(arguments)'}: ${i.message}`).join('; ');
    return rpcResult(id, toolText(`Invalid arguments — ${issues}`, true));
  }
  try {
    const out = await tool.run(parsed.data, ctx);
    return rpcResult(id, toolText(typeof out === 'string' ? out : JSON.stringify(out)));
  } catch (e: any) {
    if (e instanceof ToolError) return rpcResult(id, toolText(e.message, true));
    console.error(`[mcp] tool ${tool.name} failed:`, e);
    return rpcResult(id, toolText(`Internal error while running ${tool.name}: ${e?.message || e}`, true));
  }
}

/** One JSON-RPC message → its response, or null for notifications and client responses. */
async function handleMessage<Ctx>(msg: unknown, tools: McpTool<Ctx>[], ctx: Ctx, info: ServerInfo): Promise<object | null> {
  if (!isObject(msg) || msg.jsonrpc !== '2.0') return rpcError(null, -32600, 'Invalid Request');
  const hasId = 'id' in msg && (typeof msg.id === 'string' || typeof msg.id === 'number');
  if (typeof msg.method !== 'string') {
    // A response to a server→client request — this server never sends any.
    return hasId && !('result' in msg || 'error' in msg) ? rpcError(msg.id, -32600, 'Invalid Request') : null;
  }
  if (!hasId) return null; // notification (notifications/initialized, cancelled…): nothing to answer
  const id: JsonRpcId = msg.id;

  switch (msg.method) {
    case 'initialize': {
      const requested = isObject(msg.params) ? msg.params.protocolVersion : undefined;
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: info.name, version: info.version },
        ...(info.instructions ? { instructions: info.instructions } : {})
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, {
        tools: tools.map(t => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
        }))
      });
    case 'tools/call':
      return callTool(tools, msg.params, ctx, id);
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

/**
 * A POST body → what to send back. 202 with no body when the message(s) need
 * no answer (notifications), per the Streamable HTTP transport.
 */
export async function handleMcpPost<Ctx>(
  body: unknown,
  tools: McpTool<Ctx>[],
  ctx: Ctx,
  info: ServerInfo
): Promise<{ status: number; body?: unknown }> {
  if (body === undefined || body === null || (typeof body !== 'object')) {
    return { status: 400, body: rpcError(null, -32700, 'Parse error: expected a JSON-RPC message') };
  }
  if (Array.isArray(body)) {
    if (body.length === 0) return { status: 400, body: rpcError(null, -32600, 'Invalid Request: empty batch') };
    const out = (await Promise.all(body.map(m => handleMessage(m, tools, ctx, info)))).filter(Boolean);
    return out.length ? { status: 200, body: out } : { status: 202 };
  }
  const out = await handleMessage(body, tools, ctx, info);
  return out ? { status: 200, body: out } : { status: 202 };
}
