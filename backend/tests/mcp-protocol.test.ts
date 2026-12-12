/**
 * The hand-rolled MCP transport (src/mcp/protocol.ts): JSON-RPC framing,
 * version negotiation, tool listing and tool errors the model can act on.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { handleMcpPost, ToolError, SUPPORTED_PROTOCOL_VERSIONS, type McpTool } from '../src/mcp/protocol';

const info = { name: 'test-server', version: '9.9.9', instructions: 'be nice' };

const echo: McpTool<{ who: string }> = {
  name: 'echo',
  title: 'Echo',
  description: 'Echoes',
  inputSchema: { type: 'object', properties: { n: { type: 'integer' } } },
  args: z.object({ n: z.number().int().min(1) }).strict(),
  async run(args, ctx) {
    if (args.n === 13) throw new ToolError('unlucky number');
    if (args.n === 99) throw new Error('db down');
    return { n: args.n, who: ctx.who };
  }
};
const tools = [echo];
const ctx = { who: 'agent' };
const call = (body: unknown) => handleMcpPost(body, tools, ctx, info);
const req = (method: string, params?: unknown, id: number | string = 1) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

describe('initialize', () => {
  it('echoes a supported protocol version and advertises tools only', async () => {
    const out: any = await call(req('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c', version: '1' } }));
    expect(out.status).toBe(200);
    expect(out.body.result).toEqual({
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'test-server', version: '9.9.9' },
      instructions: 'be nice'
    });
  });

  it('answers an unknown version with the newest it supports', async () => {
    const out: any = await call(req('initialize', { protocolVersion: '1999-01-01' }));
    expect(out.body.result.protocolVersion).toBe(SUPPORTED_PROTOCOL_VERSIONS[0]);
  });
});

describe('framing', () => {
  it('answers notifications with 202 and no body', async () => {
    expect(await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).toEqual({ status: 202 });
  });

  it('ping returns an empty result with the same id', async () => {
    const out: any = await call(req('ping', undefined, 'abc'));
    expect(out.body).toEqual({ jsonrpc: '2.0', id: 'abc', result: {} });
  });

  it('rejects non JSON-RPC bodies', async () => {
    expect(((await call({ hello: 1 })) as any).body.error.code).toBe(-32600);
    expect(((await call('nope')) as any).status).toBe(400);
    expect(((await call([])) as any).status).toBe(400);
  });

  it('unknown methods are -32601', async () => {
    const out: any = await call(req('resources/list'));
    expect(out.body.error.code).toBe(-32601);
  });

  it('handles a batch, skipping notifications', async () => {
    const out: any = await call([req('ping', undefined, 1), { jsonrpc: '2.0', method: 'notifications/initialized' }, req('ping', undefined, 2)]);
    expect(out.status).toBe(200);
    expect(out.body.map((r: any) => r.id)).toEqual([1, 2]);
  });
});

describe('tools', () => {
  it('lists tools as read-only', async () => {
    const out: any = await call(req('tools/list'));
    expect(out.body.result.tools).toEqual([{
      name: 'echo',
      title: 'Echo',
      description: 'Echoes',
      inputSchema: echo.inputSchema,
      annotations: { title: 'Echo', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    }]);
  });

  it('runs a tool with its context and returns JSON text', async () => {
    const out: any = await call(req('tools/call', { name: 'echo', arguments: { n: 2 } }));
    expect(out.body.result.isError).toBeUndefined();
    expect(JSON.parse(out.body.result.content[0].text)).toEqual({ n: 2, who: 'agent' });
  });

  it('bad arguments come back as a tool error the model can fix', async () => {
    const out: any = await call(req('tools/call', { name: 'echo', arguments: { n: 0, extra: true } }));
    expect(out.body.result.isError).toBe(true);
    expect(out.body.result.content[0].text).toMatch(/^Invalid arguments — /);
  });

  it('a ToolError is shown verbatim; other failures are wrapped', async () => {
    const a: any = await call(req('tools/call', { name: 'echo', arguments: { n: 13 } }));
    expect(a.body.result).toEqual({ content: [{ type: 'text', text: 'unlucky number' }], isError: true });
    const b: any = await call(req('tools/call', { name: 'echo', arguments: { n: 99 } }));
    expect(b.body.result.isError).toBe(true);
    expect(b.body.result.content[0].text).toContain('db down');
  });

  it('an unknown tool is a protocol error', async () => {
    const out: any = await call(req('tools/call', { name: 'nope', arguments: {} }));
    expect(out.body.error.code).toBe(-32602);
  });
});
