// Hand-written MCP tools for Lead Intelligence (multi-tenant Cold->Warm->Hot pipeline,
// discovery, CSV import, signal research, BANT outbound gate, enrichment, and outreach handoff).
import { readRecord, readString } from './tool-factories';
import { requireAuthentication } from './tool-auth';
import { asErrorResult, McpTool, ToolCallResult } from './types';

const BASE_PATH = '/api/v2/lead-intelligence';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const OUTPUT_SCHEMA = {
  type: 'object' as const,
  additionalProperties: true,
  properties: {
    message: { type: 'string' },
  },
};

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const;

const okResult = (data: Record<string, unknown>, summary: string): ToolCallResult => ({
  content: [
    { type: 'text', text: summary },
    { type: 'text', text: JSON.stringify(data, null, 2) },
  ],
  structuredContent: { ...data, message: summary },
});

const unwrapEnvelope = (response: unknown): unknown => {
  const rec = readRecord(response);
  if (rec && 'data' in rec) return rec['data'];
  return response;
};

export const listLeadIntelAccountsTool: McpTool = {
  metadata: {
    resource: 'lead_intelligence',
    operation: 'read',
    tags: ['sales', 'leads', 'prospecting'],
    httpMethod: 'get',
    httpPath: `${BASE_PATH}/accounts`,
    operationId: 'lead_intelligence.accounts.list',
  },
  tool: {
    name: 'list_lead_intel_accounts',
    title: 'List Lead Intelligence prospect accounts',
    description:
      'List workspace Lead Intelligence prospect accounts filtered by temperature (cold/warm/hot), stage, or keyword.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        temperature: { type: 'string', enum: ['all', 'cold', 'warm', 'hot'] },
        stage: { type: 'string' },
        search: { type: 'string', maxLength: 120 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List Lead Intelligence prospect accounts', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List Lead Intelligence prospect accounts',
    });
    if (authError) return authError;
    const query: Record<string, unknown> = {};
    const temperature = readString(args?.['temperature']);
    if (temperature && temperature !== 'all') query['temperature'] = temperature;
    const stage = readString(args?.['stage']);
    if (stage) query['stage'] = stage;
    const search = readString(args?.['search']);
    if (search) query['search'] = search;
    if (typeof args?.['limit'] === 'number') query['limit'] = args['limit'];
    const response = await reqContext.client.get(`${BASE_PATH}/accounts`, { query });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const items = Array.isArray(data['items']) ? data['items'] : [];
    return okResult(data, `Found ${items.length} Lead Intelligence account(s).`);
  },
};

export const discoverLeadIntelAccountsTool: McpTool = {
  metadata: {
    resource: 'lead_intelligence',
    operation: 'write',
    tags: ['sales', 'leads', 'prospecting'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/accounts/discover`,
    operationId: 'lead_intelligence.accounts.discover',
  },
  tool: {
    name: 'discover_lead_intel_accounts',
    title: 'Discover Lead Intelligence accounts',
    description:
      'Discover target accounts from web search or existing CRM companies, and optionally run signal research immediately.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', maxLength: 400 },
        industries: { type: 'array', items: { type: 'string' }, maxItems: 10 },
        countries: { type: 'array', items: { type: 'string' }, maxItems: 10 },
        source: { type: 'string', enum: ['search', 'crm_list'] },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
        auto_research: { type: 'boolean' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Discover Lead Intelligence accounts', ...WRITE_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Discover Lead Intelligence accounts',
    });
    if (authError) return authError;
    const response = await reqContext.client.post(`${BASE_PATH}/accounts/discover`, {
      body: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, 'Completed Lead Intelligence account discovery.');
  },
};

export const importLeadIntelCsvTool: McpTool = {
  metadata: {
    resource: 'lead_intelligence',
    operation: 'write',
    tags: ['sales', 'leads', 'import'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/accounts/import-csv`,
    operationId: 'lead_intelligence.accounts.import_csv',
  },
  tool: {
    name: 'import_lead_intel_csv',
    title: 'Import prospect accounts from CSV into Lead Intelligence',
    description:
      'Import prospect accounts into the workspace Lead Intelligence pipeline from raw CSV text with domain deduplication.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['csv_text'],
      properties: {
        csv_text: { type: 'string', minLength: 1 },
        auto_research: { type: 'boolean' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Import prospect accounts from CSV into Lead Intelligence',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Import prospect accounts from CSV into Lead Intelligence',
    });
    if (authError) return authError;
    const csvText = readString(args?.['csv_text']);
    if (!csvText) return asErrorResult('csv_text is required.');
    const response = await reqContext.client.post(`${BASE_PATH}/accounts/import-csv`, {
      body: {
        csv_text: csvText,
        ...(typeof args?.['auto_research'] === 'boolean' ? { auto_research: args['auto_research'] } : {}),
      },
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, 'Imported prospect accounts into Lead Intelligence.');
  },
};

export const researchLeadIntelAccountTool: McpTool = {
  metadata: {
    resource: 'lead_intelligence',
    operation: 'write',
    tags: ['sales', 'leads', 'research'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/accounts/{account_id}/research`,
    operationId: 'lead_intelligence.accounts.research',
  },
  tool: {
    name: 'research_lead_intel_account',
    title: 'Research buying signals for a Lead Intelligence account',
    description: 'Run signal research and Cold/Warm/Hot scoring on a workspace Lead Intelligence account.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['account_id'],
      properties: {
        account_id: { type: 'string', description: 'UUID of the Lead Intelligence account.' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Research buying signals for a Lead Intelligence account',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Research buying signals for a Lead Intelligence account',
    });
    if (authError) return authError;
    const accountId = readString(args?.['account_id']);
    if (!accountId || !UUID_PATTERN.test(accountId)) {
      return asErrorResult('account_id must be a valid UUID.');
    }
    const response = await reqContext.client.post(`${BASE_PATH}/accounts/${accountId}/research`, {
      body: {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Researched signals for Lead Intelligence account ${accountId}.`);
  },
};

export const updateLeadIntelBantTool: McpTool = {
  metadata: {
    resource: 'lead_intelligence',
    operation: 'write',
    tags: ['sales', 'leads', 'qualification'],
    httpMethod: 'put',
    httpPath: `${BASE_PATH}/accounts/{account_id}/bant`,
    operationId: 'lead_intelligence.accounts.bant',
  },
  tool: {
    name: 'update_lead_intel_bant',
    title: 'Update BANT qualification check on a Lead Intelligence account',
    description:
      'Record Budget, Authority, Need, and Timeline (BANT) qualification status for the outbound BANT gate.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['account_id'],
      properties: {
        account_id: { type: 'string' },
        budget: { type: 'boolean' },
        authority: { type: 'boolean' },
        need: { type: 'boolean' },
        timeline: { type: 'boolean' },
        notes: { type: 'string', maxLength: 2000 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Update BANT qualification check on a Lead Intelligence account',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Update BANT qualification check on a Lead Intelligence account',
    });
    if (authError) return authError;
    const accountId = readString(args?.['account_id']);
    if (!accountId || !UUID_PATTERN.test(accountId)) {
      return asErrorResult('account_id must be a valid UUID.');
    }
    const { account_id: _ignored, ...body } = args ?? {};
    void _ignored;
    const response = await reqContext.client.put(`${BASE_PATH}/accounts/${accountId}/bant`, {
      body,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Updated BANT qualification on account ${accountId}.`);
  },
};

export const enrichLeadIntelContactsTool: McpTool = {
  metadata: {
    resource: 'lead_intelligence',
    operation: 'write',
    tags: ['sales', 'leads', 'enrichment'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/accounts/{account_id}/enrich-contacts`,
    operationId: 'lead_intelligence.accounts.enrich_contacts',
  },
  tool: {
    name: 'enrich_lead_intel_contacts',
    title: 'Enrich contacts for a Lead Intelligence account',
    description:
      'Enrich decision-maker contacts for a Lead Intelligence account and sync them into CRM Contacts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['account_id'],
      properties: {
        account_id: { type: 'string' },
        roles: { type: 'array', items: { type: 'string' }, maxItems: 10 },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Enrich contacts for a Lead Intelligence account',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Enrich contacts for a Lead Intelligence account',
    });
    if (authError) return authError;
    const accountId = readString(args?.['account_id']);
    if (!accountId || !UUID_PATTERN.test(accountId)) {
      return asErrorResult('account_id must be a valid UUID.');
    }
    const { account_id: _ignored, ...body } = args ?? {};
    void _ignored;
    const response = await reqContext.client.post(`${BASE_PATH}/accounts/${accountId}/enrich-contacts`, {
      body,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Enriched contacts for account ${accountId}.`);
  },
};

export const handoffLeadIntelOutreachTool: McpTool = {
  metadata: {
    resource: 'lead_intelligence',
    operation: 'write',
    tags: ['sales', 'leads', 'outreach'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/accounts/{account_id}/handoff-outreach`,
    operationId: 'lead_intelligence.accounts.handoff_outreach',
  },
  tool: {
    name: 'handoff_lead_intel_outreach',
    title: 'Handoff Lead Intelligence account to Sales Sequence outreach',
    description:
      'Enroll an enriched, BANT-qualified Lead Intelligence account into a Sales Sequence (enforcing sales-lane and BANT gates).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['account_id'],
      properties: {
        account_id: { type: 'string' },
        sequence_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Handoff Lead Intelligence account to Sales Sequence outreach',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Handoff Lead Intelligence account to Sales Sequence outreach',
    });
    if (authError) return authError;
    const accountId = readString(args?.['account_id']);
    if (!accountId || !UUID_PATTERN.test(accountId)) {
      return asErrorResult('account_id must be a valid UUID.');
    }
    const sequenceId = readString(args?.['sequence_id']);
    const response = await reqContext.client.post(`${BASE_PATH}/accounts/${accountId}/handoff-outreach`, {
      body: sequenceId ? { sequence_id: sequenceId } : {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Handed off account ${accountId} to outbound Sales Sequence.`);
  },
};

export const leadIntelligenceTools: McpTool[] = [
  listLeadIntelAccountsTool,
  discoverLeadIntelAccountsTool,
  importLeadIntelCsvTool,
  researchLeadIntelAccountTool,
  updateLeadIntelBantTool,
  enrichLeadIntelContactsTool,
  handoffLeadIntelOutreachTool,
];
