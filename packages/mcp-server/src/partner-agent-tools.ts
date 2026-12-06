import { AsyncLocalStorage } from 'node:async_hooks';

import { readBoolean, readRecord, readString } from './tool-factories';
import { asErrorResult, McpTool, ToolCallResult } from './types';

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// Agent-Native Affiliate Network tools (plan/partner-network/phase-0.5-agent-native-spec.md).
// Public catalog tools work with zero auth; write/account tools authenticate with a scoped
// Partner Agent API key (`skp_live_...`) via per-request Remote MCP Bearer header
// (`https://mcp.sanka.com/partner/mcp`) or `SANKA_PARTNER_AGENT_KEY` env var.

const DEFAULT_API_BASE = 'https://api.sanka.com';

const partnerAgentKeyStorage = new AsyncLocalStorage<string | null>();

export function runWithPartnerAgentKey<T>(key: string | null, fn: () => Promise<T>): Promise<T> {
  return partnerAgentKeyStorage.run(key, fn);
}

const OUTPUT_SCHEMA = {
  type: 'object' as const,
  additionalProperties: true,
  properties: {
    message: { type: 'string' },
  },
};

function resolveApiBase(clientBaseUrl: string | undefined): string {
  const configured = (process.env['SANKA_API_BASE_URL'] || clientBaseUrl || DEFAULT_API_BASE).trim();
  return configured.replace(/\/+$/, '');
}

function partnerAgentKey(): string | null {
  const scoped = partnerAgentKeyStorage.getStore();
  if (scoped !== undefined) {
    const trimmed = (scoped || '').trim();
    return trimmed || null;
  }
  const value = (process.env['SANKA_PARTNER_AGENT_KEY'] || '').trim();
  return value || null;
}

function unwrapEnvelope(payload: Record<string, unknown>): Record<string, unknown> {
  const data = readRecord(payload['data']);
  const meta = readRecord(payload['meta']);
  return {
    ...(data ?? payload),
    ...(meta?.['ctx_id'] ? { ctx_id: meta['ctx_id'] } : undefined),
  };
}

function toolResult(payload: Record<string, unknown>, summary: string): ToolCallResult {
  const structuredContent = unwrapEnvelope(payload);
  return {
    content: [
      { type: 'text', text: summary },
      { type: 'text', text: JSON.stringify(structuredContent, null, 2) },
    ],
    structuredContent,
  };
}

async function partnerFetch({
  baseUrl,
  path,
  method = 'GET',
  query,
  body,
  agentKey,
}: {
  baseUrl: string;
  path: string;
  method?: 'GET' | 'POST' | 'PUT';
  query?: Record<string, string | number | boolean | undefined>;
  body?: Record<string, unknown>;
  agentKey?: string | null;
}): Promise<{ ok: boolean; status: number; payload: Record<string, unknown> }> {
  const url = new URL(`${baseUrl}${path}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (agentKey) {
    headers['Authorization'] = `Bearer ${agentKey}`;
  }
  if (body) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(url.toString(), {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let payload: Record<string, unknown> = {};
  try {
    const parsed = (await response.json()) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return { ok: response.ok, status: response.status, payload };
}

function formatHttpFailure(status: number, payload: Record<string, unknown>): ToolCallResult {
  const err = readRecord(payload['error']);
  const message =
    readString(err?.['message']) ||
    readString(payload['detail']) ||
    `Sanka Partner API returned HTTP ${status}.`;
  return asErrorResult(message);
}

function requirePartnerAgentKey(): string | ToolCallResult {
  const key = partnerAgentKey();
  if (!key) {
    return asErrorResult(
      'Missing Partner Agent API key (skp_live_...). Pass `Authorization: Bearer skp_live_...` to https://mcp.sanka.com/partner/mcp or set SANKA_PARTNER_AGENT_KEY. Issue a scoped key at https://partner.sanka.com (API & MCP).',
    );
  }
  return key;
}

export const partnerSearchAiProgramsTool: McpTool = {
  metadata: {
    resource: 'partner_directory',
    operation: 'read',
    tags: ['partner', 'affiliate', 'ai-tools', 'directory'],
    httpMethod: 'get',
    httpPath: '/api/v2/public/partner-directory/programs',
    operationId: 'partner.directory.search',
  },
  tool: {
    name: 'partner_search_ai_programs',
    title: 'Search AI tool affiliate programs',
    description:
      'Search verified AI SaaS and AI tool affiliate & partner programs in the Sanka Partner Directory by keyword, category, commission model, minimum rate, cookie window, or network. Uses authenticated bookmark/link hydration when SANKA_PARTNER_AGENT_KEY is set.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Search tool name, domain, or keyword.' },
        category: {
          type: 'string',
          description:
            'Category slug (e.g. ai-agents-automation, ai-coding-devtools, ai-video-avatars, ai-voice-audio, ai-image-design, ai-writing-seo, ai-sales-gtm, ai-support-chatbots, ai-meetings-productivity, ai-data-research, ai-cloud-infra, ai-nocode-builders).',
        },
        commission_model: {
          type: 'string',
          enum: ['recurring', 'one_time', 'hybrid', 'cpa_lead', 'tiered', 'credits_only'],
        },
        min_rate: { type: 'number', minimum: 0, maximum: 100 },
        min_cookie_days: { type: 'integer', minimum: 0, maximum: 730 },
        network: { type: 'string' },
        deal_reg: { type: 'boolean' },
        sort: { type: 'string', enum: ['verified', 'rate_desc', 'newest', 'name'] },
        page: { type: 'integer', minimum: 1, maximum: 1000 },
        page_size: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'Search AI tool affiliate programs',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const key = partnerAgentKey();
    const baseUrl = resolveApiBase(reqContext.client.baseURL);
    const path = key ? '/api/v2/partner-agent/programs' : '/api/v2/public/partner-directory/programs';
    const res = await partnerFetch({
      baseUrl,
      path,
      agentKey: key,
      query: {
        q: readString(args?.['query']),
        category: readString(args?.['category']),
        commission_model: readString(args?.['commission_model']),
        min_rate: readNumber(args?.['min_rate']),
        min_cookie_days: readNumber(args?.['min_cookie_days']),
        network: readString(args?.['network']),
        deal_reg: readBoolean(args?.['deal_reg']),
        sort: readString(args?.['sort']),
        page: readNumber(args?.['page']),
        page_size: readNumber(args?.['page_size']),
      },
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, 'Loaded matching AI tool affiliate programs.');
  },
};

export const partnerGetProgramDetailTool: McpTool = {
  metadata: {
    resource: 'partner_directory',
    operation: 'read',
    tags: ['partner', 'affiliate', 'ai-tools', 'directory'],
    httpMethod: 'get',
    httpPath: '/api/v2/public/partner-directory/programs/{slug}',
    operationId: 'partner.directory.detail',
  },
  tool: {
    name: 'partner_get_program_detail',
    title: 'Get AI affiliate program details',
    description:
      'Fetch full verified terms, payout methods, cookie days, recurring duration, and official signup URL for one AI tool program by slug.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['slug'],
      properties: {
        slug: { type: 'string', minLength: 1, maxLength: 120 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'Get AI affiliate program details',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const slug = readString(args?.['slug']);
    if (!slug) return asErrorResult('slug is required.');
    const baseUrl = resolveApiBase(reqContext.client.baseURL);
    const res = await partnerFetch({
      baseUrl,
      path: `/api/v2/public/partner-directory/programs/${encodeURIComponent(slug)}`,
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, `Loaded affiliate program details for ${slug}.`);
  },
};

export const partnerGetAgentProfileTool: McpTool = {
  metadata: {
    resource: 'partner_agent',
    operation: 'read',
    tags: ['partner', 'affiliate', 'agent'],
    httpMethod: 'get',
    httpPath: '/api/v2/partner-agent/me',
    operationId: 'partner.agent.me',
  },
  tool: {
    name: 'partner_get_agent_profile',
    title: 'Get Partner Agent identity and disclosures',
    description:
      'Inspect the active Sanka Partner account, allowed scopes, rate limit, and mandatory EN/JA affiliate disclosure texts for SANKA_PARTNER_AGENT_KEY.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'Get Partner Agent identity and disclosures',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext }) => {
    const key = requirePartnerAgentKey();
    if (typeof key !== 'string') return key;
    const res = await partnerFetch({
      baseUrl: resolveApiBase(reqContext.client.baseURL),
      path: '/api/v2/partner-agent/me',
      agentKey: key,
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, 'Loaded Partner Agent profile and mandatory disclosures.');
  },
};

export const partnerListLinksTool: McpTool = {
  metadata: {
    resource: 'partner_agent',
    operation: 'read',
    tags: ['partner', 'affiliate', 'links'],
    httpMethod: 'get',
    httpPath: '/api/v2/partner-agent/links',
    operationId: 'partner.agent.links.list',
  },
  tool: {
    name: 'partner_list_links',
    title: 'List Partner referral and external AI links',
    description:
      'List all Sanka native referral links and external AI tool /r/<code> links for the authenticated partner along with 30-day clicks and link health.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'List Partner referral and external AI links',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext }) => {
    const key = requirePartnerAgentKey();
    if (typeof key !== 'string') return key;
    const res = await partnerFetch({
      baseUrl: resolveApiBase(reqContext.client.baseURL),
      path: '/api/v2/partner-agent/links',
      agentKey: key,
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, 'Loaded partner referral and external AI tool links.');
  },
};

export const partnerCreateReferralLinkTool: McpTool = {
  metadata: {
    resource: 'partner_agent',
    operation: 'write',
    tags: ['partner', 'affiliate', 'links'],
    httpMethod: 'post',
    httpPath: '/api/v2/partner-agent/links/native',
    operationId: 'partner.agent.links.native.create',
  },
  tool: {
    name: 'partner_create_referral_link',
    title: 'Create a Sanka referral link',
    description:
      'Create a tracked sanka.com/r/<code> Sanka Native referral link and return the URL alongside mandatory EN/JA affiliate disclosure text.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['label'],
      properties: {
        label: { type: 'string', minLength: 1, maxLength: 80 },
        target: { type: 'string', enum: ['site', 'signup'] },
        path: { type: 'string', description: 'Optional path on sanka.com starting with /.' },
        code: { type: 'string', description: 'Optional custom slug (3-40 chars).' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'Create a Sanka referral link',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const key = requirePartnerAgentKey();
    if (typeof key !== 'string') return key;
    const label = readString(args?.['label']);
    if (!label) return asErrorResult('label is required.');
    const body: Record<string, unknown> = { label };
    const target = readString(args?.['target']);
    const path = readString(args?.['path']);
    const code = readString(args?.['code']);
    if (target) body['target'] = target;
    if (path) body['path'] = path;
    if (code) body['code'] = code;

    const res = await partnerFetch({
      baseUrl: resolveApiBase(reqContext.client.baseURL),
      path: '/api/v2/partner-agent/links/native',
      method: 'POST',
      agentKey: key,
      body,
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, 'Created tracked Sanka referral link with disclosure text.');
  },
};

export const partnerCreateExternalLinkTool: McpTool = {
  metadata: {
    resource: 'partner_agent',
    operation: 'write',
    tags: ['partner', 'affiliate', 'links', 'ai-tools'],
    httpMethod: 'post',
    httpPath: '/api/v2/partner-agent/links/external',
    operationId: 'partner.agent.links.external.create',
  },
  tool: {
    name: 'partner_create_external_link',
    title: 'Register an external AI tool affiliate link',
    description:
      'Register your own external AI tool affiliate URL as a tracked sanka.com/r/<code> link (enforcing the vendor/network domain allowlist) and optionally publish it on your AI Stack.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['program_id', 'label', 'destination_url'],
      properties: {
        program_id: { type: 'string', minLength: 1, maxLength: 64 },
        label: { type: 'string', minLength: 1, maxLength: 80 },
        destination_url: { type: 'string', minLength: 10, maxLength: 2000 },
        code: { type: 'string', description: 'Optional custom slug (3-40 chars).' },
        show_on_stack: { type: 'boolean' },
        stack_blurb: { type: 'string', maxLength: 240 },
        stack_sort_order: { type: 'integer', minimum: 0, maximum: 10000 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'Register an external AI tool affiliate link',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const key = requirePartnerAgentKey();
    if (typeof key !== 'string') return key;
    const programId = readString(args?.['program_id']);
    const label = readString(args?.['label']);
    const destinationUrl = readString(args?.['destination_url']);
    if (!programId || !label || !destinationUrl) {
      return asErrorResult('program_id, label, and destination_url are required.');
    }
    const body: Record<string, unknown> = {
      program_id: programId,
      label,
      destination_url: destinationUrl,
    };
    const code = readString(args?.['code']);
    const showOnStack = readBoolean(args?.['show_on_stack']);
    const stackBlurb = readString(args?.['stack_blurb']);
    const stackSortOrder = readNumber(args?.['stack_sort_order']);
    if (code) body['code'] = code;
    if (showOnStack !== undefined) body['show_on_stack'] = showOnStack;
    if (stackBlurb) body['stack_blurb'] = stackBlurb;
    if (stackSortOrder !== undefined) body['stack_sort_order'] = stackSortOrder;

    const res = await partnerFetch({
      baseUrl: resolveApiBase(reqContext.client.baseURL),
      path: '/api/v2/partner-agent/links/external',
      method: 'POST',
      agentKey: key,
      body,
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, 'Registered tracked external AI tool affiliate link.');
  },
};

export const partnerUpdateAiStackTool: McpTool = {
  metadata: {
    resource: 'partner_agent',
    operation: 'write',
    tags: ['partner', 'affiliate', 'ai-stack'],
    httpMethod: 'put',
    httpPath: '/api/v2/partner-agent/stack',
    operationId: 'partner.agent.stack.update',
  },
  tool: {
    name: 'partner_update_ai_stack',
    title: 'Update public AI Stack profile',
    description:
      'Create, update, or publish your public AI Stack page at https://sanka.com/partners/stack/<handle> with mandatory EN/JA affiliate disclosure.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['handle', 'display_name'],
      properties: {
        handle: { type: 'string', minLength: 3, maxLength: 40 },
        display_name: { type: 'string', minLength: 1, maxLength: 80 },
        headline: { type: 'string', maxLength: 160 },
        bio: { type: 'string', maxLength: 600 },
        website_url: { type: 'string', maxLength: 500 },
        disclosure_locale: { type: 'string', enum: ['en', 'ja'] },
        is_published: { type: 'boolean' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'Update public AI Stack profile',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const key = requirePartnerAgentKey();
    if (typeof key !== 'string') return key;
    const handle = readString(args?.['handle']);
    const displayName = readString(args?.['display_name']);
    if (!handle || !displayName) {
      return asErrorResult('handle and display_name are required.');
    }
    const body: Record<string, unknown> = {
      handle,
      display_name: displayName,
      disclosure_locale: readString(args?.['disclosure_locale']) || 'en',
      is_published: readBoolean(args?.['is_published']) ?? false,
    };
    const headline = readString(args?.['headline']);
    const bio = readString(args?.['bio']);
    const websiteUrl = readString(args?.['website_url']);
    if (headline !== undefined) body['headline'] = headline;
    if (bio !== undefined) body['bio'] = bio;
    if (websiteUrl !== undefined) body['website_url'] = websiteUrl;

    const res = await partnerFetch({
      baseUrl: resolveApiBase(reqContext.client.baseURL),
      path: '/api/v2/partner-agent/stack',
      method: 'PUT',
      agentKey: key,
      body,
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, `Updated AI Stack profile @${handle}.`);
  },
};

export const partnerApplyToProgramTool: McpTool = {
  metadata: {
    resource: 'partner_agent',
    operation: 'write',
    tags: ['partner', 'affiliate', 'apply', 'ai-tools'],
    httpMethod: 'post',
    httpPath: '/api/v2/partner-agent/programs/{slug_or_id}/apply',
    operationId: 'partner.agent.programs.apply',
  },
  tool: {
    name: 'partner_apply_to_program',
    title: 'Apply to an AI tool affiliate program',
    description:
      'Apply to an AI tool affiliate program by slug or UUID. For auto-approved Sanka Native programs, immediately approves and returns a ready-to-share sanka.com/r/<code> referral link with mandatory EN/JA disclosures. For external programs requiring vendor KYC/CAPTCHA, records partner demand and returns the official signup URL plus a prefilled application pitch kit.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['slug_or_id'],
      properties: {
        slug_or_id: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Program slug (e.g. "sanka", "n8n") or program UUID.',
        },
        pitch_note: {
          type: 'string',
          maxLength: 1000,
          description: 'Optional audience/channel description for vendor review or pitch kit.',
        },
        custom_code: {
          type: 'string',
          description: 'Optional preferred short link code (3-40 chars) for auto-approved Native programs.',
        },
        auto_add_to_stack: {
          type: 'boolean',
          description: 'When true, publishes the issued Native link on your public AI Stack.',
        },
        stack_blurb: {
          type: 'string',
          maxLength: 240,
          description: 'Optional short blurb if auto_add_to_stack is true.',
        },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'Apply to an AI tool affiliate program',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const key = requirePartnerAgentKey();
    if (typeof key !== 'string') return key;
    const slugOrId = readString(args?.['slug_or_id']);
    if (!slugOrId) return asErrorResult('slug_or_id is required.');
    const body: Record<string, unknown> = { source_channel: 'agent_mcp' };
    const pitchNote = readString(args?.['pitch_note']);
    const customCode = readString(args?.['custom_code']);
    const autoAddToStack = readBoolean(args?.['auto_add_to_stack']);
    const stackBlurb = readString(args?.['stack_blurb']);
    if (pitchNote) body['pitch_note'] = pitchNote;
    if (customCode) body['custom_code'] = customCode;
    if (autoAddToStack !== undefined) body['auto_add_to_stack'] = autoAddToStack;
    if (stackBlurb) body['stack_blurb'] = stackBlurb;

    const res = await partnerFetch({
      baseUrl: resolveApiBase(reqContext.client.baseURL),
      path: `/api/v2/partner-agent/programs/${encodeURIComponent(slugOrId)}/apply`,
      method: 'POST',
      agentKey: key,
      body,
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, `Processed affiliate program application for ${slugOrId}.`);
  },
};

export const partnerListApplicationsTool: McpTool = {
  metadata: {
    resource: 'partner_agent',
    operation: 'read',
    tags: ['partner', 'affiliate', 'apply'],
    httpMethod: 'get',
    httpPath: '/api/v2/partner-agent/applications',
    operationId: 'partner.agent.applications.list',
  },
  tool: {
    name: 'partner_list_applications',
    title: 'List affiliate program applications',
    description:
      'List all affiliate program applications submitted by your partner account (approved Sanka Native programs with issued /r/<code> links, pending vendor approvals, and external signup kits).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: ['approved', 'pending_vendor', 'external_action_required', 'rejected', 'revoked'],
        },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'List affiliate program applications',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const key = requirePartnerAgentKey();
    if (typeof key !== 'string') return key;
    const res = await partnerFetch({
      baseUrl: resolveApiBase(reqContext.client.baseURL),
      path: '/api/v2/partner-agent/applications',
      agentKey: key,
      query: { status: readString(args?.['status']) },
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, 'Loaded partner affiliate program applications.');
  },
};

export const partnerRecommendAndApplyTool: McpTool = {
  metadata: {
    resource: 'partner_agent',
    operation: 'write',
    tags: ['partner', 'affiliate', 'recommend', 'apply'],
    httpMethod: 'post',
    httpPath: '/api/v2/partner-agent/recommend',
    operationId: 'partner.agent.recommend',
  },
  tool: {
    name: 'partner_recommend_and_apply',
    title: 'Recommend and auto-apply to AI affiliate programs',
    description:
      'Find top-paying verified AI affiliate programs for a use case or category and automatically apply to eligible auto-approved Sanka Native programs in one call (returning live /r/<code> links and mandatory EN/JA disclosures alongside external program matches).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Optional use case or keyword.' },
        category: { type: 'string', description: 'Optional AI tool category slug.' },
        commission_model: {
          type: 'string',
          enum: ['recurring', 'one_time', 'hybrid', 'cpa_lead', 'tiered', 'credits_only'],
        },
        min_rate: { type: 'number', minimum: 0, maximum: 100 },
        min_cookie_days: { type: 'integer', minimum: 0, maximum: 730 },
        network: { type: 'string' },
        auto_apply_native: {
          type: 'boolean',
          description:
            'Default true. Immediately applies and mints /r/<code> links for eligible Sanka Native matches.',
        },
        pitch_note: { type: 'string', maxLength: 1000 },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'noauth' }],
    annotations: {
      title: 'Recommend and auto-apply to AI affiliate programs',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const key = requirePartnerAgentKey();
    if (typeof key !== 'string') return key;
    const body: Record<string, unknown> = {
      source_channel: 'agent_mcp',
      auto_apply_native: readBoolean(args?.['auto_apply_native']) ?? true,
    };
    const q = readString(args?.['query']);
    const category = readString(args?.['category']);
    const commissionModel = readString(args?.['commission_model']);
    const minRate = readNumber(args?.['min_rate']);
    const minCookieDays = readNumber(args?.['min_cookie_days']);
    const network = readString(args?.['network']);
    const pitchNote = readString(args?.['pitch_note']);
    const limit = readNumber(args?.['limit']);
    if (q) body['q'] = q;
    if (category) body['category'] = category;
    if (commissionModel) body['commission_model'] = commissionModel;
    if (minRate !== undefined) body['min_rate'] = minRate;
    if (minCookieDays !== undefined) body['min_cookie_days'] = minCookieDays;
    if (network) body['network'] = network;
    if (pitchNote) body['pitch_note'] = pitchNote;
    if (limit !== undefined) body['limit'] = limit;

    const res = await partnerFetch({
      baseUrl: resolveApiBase(reqContext.client.baseURL),
      path: '/api/v2/partner-agent/recommend',
      method: 'POST',
      agentKey: key,
      body,
    });
    if (!res.ok) return formatHttpFailure(res.status, res.payload);
    return toolResult(res.payload, 'Loaded recommended AI affiliate programs and auto-apply results.');
  },
};

export const partnerAgentTools: McpTool[] = [
  partnerSearchAiProgramsTool,
  partnerGetProgramDetailTool,
  partnerGetAgentProfileTool,
  partnerListLinksTool,
  partnerCreateReferralLinkTool,
  partnerCreateExternalLinkTool,
  partnerUpdateAiStackTool,
  partnerApplyToProgramTool,
  partnerListApplicationsTool,
  partnerRecommendAndApplyTool,
];
