import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import express from 'express';
import { partnerAgentTools, runWithPartnerAgentKey } from './partner-agent-tools';
import { SANKA_MCP_SERVER_VERSION } from './server';
import type { McpRequestContext } from './types';

export const PARTNER_MCP_PATH = '/partner/mcp';

const PARTNER_KEY_PREFIX = 'skp_live_';
const MIN_PARTNER_KEY_LENGTH = 20;

const PARTNER_MCP_INSTRUCTIONS =
  'Sanka Partner Agent-Native Affiliate Network MCP server. ' +
  'Use partner_search_ai_programs and partner_get_program_detail with zero auth, ' +
  'or send Authorization: Bearer skp_live_... to auto-apply to Sanka Native programs, ' +
  'create tracked /r/<code> links, and update your public AI Stack. ' +
  'Always include the mandatory EN/JA affiliate disclosure returned by the API.';

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

type PartnerAuthResolution =
  | { ok: true; key: string | null }
  | { ok: false; error: string; description: string };

export function resolvePartnerAgentKeyFromHeaders(
  headers: express.Request['headers'],
): PartnerAuthResolution {
  const authHeader = singleHeader(headers['authorization'])?.trim();
  if (authHeader) {
    if (!authHeader.toLowerCase().startsWith('bearer ')) {
      return {
        ok: false,
        error: 'invalid_partner_key',
        description:
          'Expected Authorization: Bearer skp_live_... from https://partner.sanka.com (API & MCP).',
      };
    }
    const token = authHeader.slice(7).trim();
    if (!token.startsWith(PARTNER_KEY_PREFIX) || token.length < MIN_PARTNER_KEY_LENGTH) {
      return {
        ok: false,
        error: 'invalid_partner_key',
        description:
          'Partner MCP expects a scoped Partner Agent API key (skp_live_...) in Authorization: Bearer <key>.',
      };
    }
    return { ok: true, key: token };
  }

  const altHeader = singleHeader(headers['x-sanka-partner-agent-key'])?.trim();
  if (altHeader) {
    if (!altHeader.startsWith(PARTNER_KEY_PREFIX) || altHeader.length < MIN_PARTNER_KEY_LENGTH) {
      return {
        ok: false,
        error: 'invalid_partner_key',
        description: 'X-Sanka-Partner-Agent-Key must be a scoped Partner Agent API key (skp_live_...).',
      };
    }
    return { ok: true, key: altHeader };
  }

  return { ok: true, key: null };
}

const toolMap = Object.fromEntries(partnerAgentTools.map((mcpTool) => [mcpTool.tool.name, mcpTool]));

function buildPartnerMcpServer({
  apiBaseUrl,
  partnerKey,
}: {
  apiBaseUrl: string;
  partnerKey: string | null;
}): McpServer {
  const mcpServer = new McpServer(
    {
      name: 'sanka-partner-mcp',
      version: SANKA_MCP_SERVER_VERSION,
    },
    {
      capabilities: { tools: {} },
      instructions: PARTNER_MCP_INSTRUCTIONS,
    },
  );

  mcpServer.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: partnerAgentTools.map((mcpTool) => mcpTool.tool),
  }));

  mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const mcpTool = toolMap[name];
    if (!mcpTool) {
      throw new Error(`Unknown partner tool: ${name}`);
    }
    const reqContext: McpRequestContext = {
      client: { baseURL: apiBaseUrl } as McpRequestContext['client'],
    };
    return runWithPartnerAgentKey(partnerKey, () => mcpTool.handler({ reqContext, args }));
  });

  return mcpServer;
}

export function handlePartnerStreamableRequest({
  apiBaseUrl,
}: {
  apiBaseUrl?: string | undefined;
}): express.RequestHandler {
  const resolvedBaseUrl = (apiBaseUrl || process.env['SANKA_API_BASE_URL'] || 'https://api.sanka.com')
    .trim()
    .replace(/\/+$/, '');

  return async (req: express.Request, res: express.Response) => {
    const auth = resolvePartnerAgentKeyFromHeaders(req.headers);
    if (!auth.ok) {
      res.setHeader(
        'WWW-Authenticate',
        'Bearer realm="sanka-partner-mcp", error="invalid_token", error_description="Pass Authorization: Bearer skp_live_..."',
      );
      res.status(401).json({
        error: auth.error,
        error_description: auth.description,
      });
      return;
    }

    const server = buildPartnerMcpServer({
      apiBaseUrl: resolvedBaseUrl,
      partnerKey: auth.key,
    });
    const transport = new StreamableHTTPServerTransport();
    await server.connect(transport as any);

    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    await transport.handleRequest(req, res, req.body);
  };
}
