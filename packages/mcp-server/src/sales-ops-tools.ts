// Hand-written MCP tools for P0 Agent-First Sales Ops & Sales Parity:
// - Cross-channel contact resolution & deduplication
// - Version-pinned buyer offer shares + Stripe Checkout links
// - Atomic sales-to-delivery handoffs (Project + Kickoff Tasks + Invoice + Pilot KPIs)
// - Same-cohort sales funnel & chat-to-call reporting
// - Unified ops delivery & sync failure queue
// - Parity for Estimate versioning, Association stakeholder labels, Lead scoring,
//   Pre-Call Briefs, Calendar no-show, and Form views.
import { readRecord, readString } from './tool-factories';
import { requireAuthentication } from './tool-auth';
import { salesPublishingTools } from './sales-publishing-tools';
import { asErrorResult, McpTool, ToolCallResult } from './types';

const SALES_OPS_BASE = '/api/v2/sales-ops';
const SALES_ENG_BASE = '/api/v2/sanka-ai/apps/sales-engagement';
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

const idempotencyHeaders = (
  args: Record<string, unknown> | undefined,
): Record<string, string> | undefined => {
  const key = readString(args?.['idempotency_key']);
  return key ? { 'Idempotency-Key': key } : undefined;
};

// ------------------------------------------------------------------ 1. Cross-Channel Contact Resolution

export const resolveOrUpsertContactTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'contacts', 'dedup', 'inbound'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/contacts/resolve`,
    operationId: 'sales_ops.contacts.resolve',
  },
  tool: {
    name: 'resolve_or_upsert_contact',
    title: 'Resolve or upsert a contact across channels without duplicates',
    description:
      'Match an inbound or outbound lead across email, phone, and WhatsApp/LINE identity. Preserves existing owner on conflict unless force_reassign_owner is true, optionally links a messaging thread, and records the inbound/outbound lifecycle event.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        email: { type: 'string', maxLength: 320 },
        phone: { type: 'string', maxLength: 64 },
        whatsapp_bsuid: { type: 'string', maxLength: 160 },
        external_channel: { type: 'string', maxLength: 32 },
        external_handle: { type: 'string', maxLength: 160 },
        name: { type: 'string', maxLength: 200 },
        last_name: { type: 'string', maxLength: 200 },
        company_name: { type: 'string', maxLength: 240 },
        company_domain: { type: 'string', maxLength: 253 },
        source: { type: 'string', maxLength: 64 },
        campaign_ref: { type: 'string', maxLength: 160 },
        cohort_type: { type: 'string', enum: ['inbound', 'outbound'] },
        owner_user_id: { type: 'integer', minimum: 1 },
        force_reassign_owner: { type: 'boolean' },
        create_if_missing: { type: 'boolean' },
        link_messaging_thread_id: { type: 'string', maxLength: 64 },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Resolve or upsert a contact across channels without duplicates',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Resolve or upsert a contact across channels',
    });
    if (authError) return authError;
    const headers = idempotencyHeaders(args);
    const { idempotency_key: _ignored, ...body } = args ?? {};
    void _ignored;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/contacts/resolve`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      data['created'] ?
        `Created new contact ${readString(data['contact_id']) ?? ''}.`
      : `Matched existing contact ${readString(data['contact_id']) ?? ''} by ${
          readString(data['matched_by']) ?? 'identifier'
        }.`,
    );
  },
};

// ------------------------------------------------------------------ 2. Offer Shares + Stripe Checkout

export const createOfferShareTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'estimates', 'offers', 'stripe', 'checkout'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/offers`,
    operationId: 'sales_ops.offers.create',
  },
  tool: {
    name: 'create_offer_share',
    title: 'Create a buyer-facing versioned Offer Share (optional Stripe Checkout)',
    description:
      'Create a shareable buyer-facing acceptance page pinned to an exact Estimate version, with optional Stripe Checkout link for deposit or full payment. Records the offer_sent lifecycle event.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['estimate_id'],
      properties: {
        estimate_id: { type: 'string' },
        deal_id: { type: 'string' },
        contact_id: { type: 'string' },
        company_id: { type: 'string' },
        title: { type: 'string', maxLength: 240 },
        summary: { type: 'string', maxLength: 4000 },
        deliverables: { type: 'array', items: { type: 'string' }, maxItems: 50 },
        deposit_percent: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
        discount_percent: { type: 'number', minimum: 0, maximum: 100 },
        margin_percent: { type: 'number', minimum: -100, maximum: 100 },
        expires_in_days: { type: 'integer', minimum: 1, maximum: 365 },
        include_stripe_checkout: { type: 'boolean' },
        stripe_success_url: { type: 'string', maxLength: 1000 },
        stripe_cancel_url: { type: 'string', maxLength: 1000 },
        channel: { type: 'string', maxLength: 32 },
        cohort_type: { type: 'string', enum: ['inbound', 'outbound'] },
        source: { type: 'string', maxLength: 64 },
        campaign_ref: { type: 'string', maxLength: 160 },
        transition_path: {
          type: 'string',
          enum: ['direct', 'chat_only', 'call_only', 'chat_to_call'],
        },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Create a buyer-facing versioned Offer Share (optional Stripe Checkout)',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Create a buyer-facing versioned Offer Share',
    });
    if (authError) return authError;
    const estimateId = readString(args?.['estimate_id']);
    if (!estimateId || !UUID_PATTERN.test(estimateId)) {
      return asErrorResult('estimate_id must be a valid UUID.');
    }
    const headers = idempotencyHeaders(args);
    const { idempotency_key: _ignored, ...body } = args ?? {};
    void _ignored;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/offers`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Created Offer Share v${String(data['estimate_version'] ?? 1)}: ${
        readString(data['public_url']) ?? ''
      }`,
    );
  },
};

export const listOfferSharesTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'estimates', 'offers'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/offers`,
    operationId: 'sales_ops.offers.list',
  },
  tool: {
    name: 'list_offer_shares',
    title: 'List buyer-facing Offer Shares and acceptance/payment status',
    description:
      'List Offer Shares in the workspace, optionally filtered by deal_id, estimate_id, buyer_status, or payment_status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        deal_id: { type: 'string' },
        estimate_id: { type: 'string' },
        buyer_status: {
          type: 'string',
          enum: ['pending_approval', 'sent', 'viewed', 'accepted', 'changes_requested', 'expired'],
        },
        payment_status: { type: 'string', enum: ['none', 'pending', 'paid', 'expired'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List buyer-facing Offer Shares', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List buyer-facing Offer Shares',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/offers`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const items = Array.isArray(data['items']) ? data['items'] : [];
    return okResult(data, `Found ${items.length} Offer Share(s).`);
  },
};

export const getOfferShareTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'estimates', 'offers', 'stripe'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/offers/{offer_id}`,
    operationId: 'sales_ops.offers.get',
  },
  tool: {
    name: 'get_offer_share',
    title: 'Get Offer Share details and sync Stripe payment status',
    description:
      'Read one Offer Share including exact Estimate version, buyer acceptance, and Stripe Checkout payment status (set sync_stripe=true to refresh live status from Stripe).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['offer_id'],
      properties: {
        offer_id: { type: 'string' },
        sync_stripe: { type: 'boolean' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Get Offer Share details', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({ reqContext, toolTitle: 'Get Offer Share details' });
    if (authError) return authError;
    const offerId = readString(args?.['offer_id']);
    if (!offerId || !UUID_PATTERN.test(offerId)) {
      return asErrorResult('offer_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/offers/${offerId}`, {
      query: typeof args?.['sync_stripe'] === 'boolean' ? { sync_stripe: args['sync_stripe'] } : {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Offer ${offerId}: buyer_status=${readString(data['buyer_status']) ?? 'unknown'}, payment_status=${
        readString(data['payment_status']) ?? 'none'
      }.`,
    );
  },
};

export const createOfferStripeCheckoutTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'offers', 'stripe', 'checkout'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/offers/{offer_id}/stripe-checkout`,
    operationId: 'sales_ops.offers.stripe_checkout',
  },
  tool: {
    name: 'create_offer_stripe_checkout',
    title: 'Generate a Stripe Checkout payment link for an Offer Share',
    description:
      'Create or refresh a Stripe Checkout Session URL for an existing Offer Share using the workspace Stripe channel.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['offer_id'],
      properties: {
        offer_id: { type: 'string' },
        deposit_percent: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
        success_url: { type: 'string', maxLength: 1000 },
        cancel_url: { type: 'string', maxLength: 1000 },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Generate a Stripe Checkout payment link for an Offer Share',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Generate a Stripe Checkout payment link for an Offer Share',
    });
    if (authError) return authError;
    const offerId = readString(args?.['offer_id']);
    if (!offerId || !UUID_PATTERN.test(offerId)) {
      return asErrorResult('offer_id must be a valid UUID.');
    }
    const headers = idempotencyHeaders(args);
    const { offer_id: _id, idempotency_key: _key, ...body } = args ?? {};
    void _id;
    void _key;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/offers/${offerId}/stripe-checkout`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Stripe Checkout URL ready for offer ${offerId}: ${readString(data['stripe_checkout_url']) ?? ''}`,
    );
  },
};

// ------------------------------------------------------------------ 3. Atomic Delivery Handoff

export const executeDealHandoffTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'deals', 'handoff', 'delivery', 'finance'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/handoffs`,
    operationId: 'sales_ops.handoffs.execute',
  },
  tool: {
    name: 'execute_deal_handoff',
    title: 'Execute atomic Sales-to-Delivery handoff for a won Deal',
    description:
      'Atomically create a Delivery Project, Kickoff Tasks, optional Draft Invoice, and persisted Handoff Packet (with agreed scope, deliverables, measurable pilot KPIs baseline/target, and stakeholders) while keeping closed_won distinct from invoice paid.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['deal_id', 'agreed_scope'],
      properties: {
        deal_id: { type: 'string' },
        estimate_id: { type: 'string' },
        contract_id: { type: 'string' },
        company_id: { type: 'string' },
        primary_contact_id: { type: 'string' },
        agreed_scope: { type: 'string', minLength: 1, maxLength: 6000 },
        deliverables: { type: 'array', items: { type: 'string' }, maxItems: 50 },
        success_metrics: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'baseline', 'target'],
            properties: {
              name: { type: 'string' },
              baseline: { type: 'string' },
              target: { type: 'string' },
              unit: { type: 'string' },
            },
          },
        },
        stakeholders: {
          type: 'array',
          maxItems: 30,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'role'],
            properties: {
              contact_id: { type: 'string' },
              name: { type: 'string' },
              email: { type: 'string' },
              role: { type: 'string' },
            },
          },
        },
        target_kickoff_date: { type: 'string', description: 'YYYY-MM-DD' },
        delivery_owner_user_id: { type: 'integer', minimum: 1 },
        billing_mode: {
          type: 'string',
          enum: ['deposit_invoice', 'full_invoice', 'recurring_subscription', 'po_fulfillment', 'none'],
        },
        deposit_percent: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
        create_project: { type: 'boolean' },
        create_kickoff_tasks: { type: 'boolean' },
        create_invoice: { type: 'boolean' },
        cohort_type: { type: 'string', enum: ['outbound', 'inbound'] },
        source: { type: 'string', maxLength: 64 },
        campaign_ref: { type: 'string', maxLength: 160 },
        channel: { type: 'string', maxLength: 32 },
        transition_path: {
          type: 'string',
          enum: ['direct', 'chat_only', 'call_only', 'chat_to_call'],
        },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Execute atomic Sales-to-Delivery handoff for a won Deal',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Execute atomic Sales-to-Delivery handoff',
    });
    if (authError) return authError;
    const dealId = readString(args?.['deal_id']);
    if (!dealId || !UUID_PATTERN.test(dealId)) {
      return asErrorResult('deal_id must be a valid UUID.');
    }
    const headers = idempotencyHeaders(args);
    const { idempotency_key: _key, ...body } = args ?? {};
    void _key;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/handoffs`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Executed handoff ${readString(data['id']) ?? ''} for deal ${dealId} (project=${
        readString(data['project_id']) ?? 'none'
      }, invoice=${readString(data['invoice_id']) ?? 'none'}).`,
    );
  },
};

export const listDealHandoffsTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'deals', 'handoff', 'delivery'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/handoffs`,
    operationId: 'sales_ops.handoffs.list',
  },
  tool: {
    name: 'list_deal_handoffs',
    title: 'List Sales-to-Delivery handoff packets',
    description:
      'List Deal handoff packets including agreed scope, pilot KPI baseline/target, created Project/Tasks/Invoice IDs, and closed-won vs paid timestamps.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        deal_id: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List Sales-to-Delivery handoff packets', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List Sales-to-Delivery handoff packets',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/handoffs`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const items = Array.isArray(data['items']) ? data['items'] : [];
    return okResult(data, `Found ${items.length} deal handoff packet(s).`);
  },
};

export const getDealHandoffTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'deals', 'handoff', 'delivery'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/handoffs/{handoff_id}`,
    operationId: 'sales_ops.handoffs.get',
  },
  tool: {
    name: 'get_deal_handoff',
    title: 'Get one Sales-to-Delivery handoff packet',
    description:
      'Read one Sales-to-Delivery handoff packet including agreed scope, pilot success metrics (baseline and target), stakeholders, and linked delivery/finance records.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['handoff_id'],
      properties: {
        handoff_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Get one Sales-to-Delivery handoff packet', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Get one Sales-to-Delivery handoff packet',
    });
    if (authError) return authError;
    const handoffId = readString(args?.['handoff_id']);
    if (!handoffId || !UUID_PATTERN.test(handoffId)) {
      return asErrorResult('handoff_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/handoffs/${handoffId}`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Loaded handoff packet ${handoffId}.`);
  },
};

// ------------------------------------------------------------------ 4. Cohort & Funnel Reporting

export const recordSalesLifecycleEventTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'analytics', 'cohort', 'funnel'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/lifecycle-events`,
    operationId: 'sales_ops.lifecycle_events.record',
  },
  tool: {
    name: 'record_sales_lifecycle_event',
    title: 'Record an idempotent sales funnel lifecycle event',
    description:
      'Record a stage transition (captured, contacted, replied, responded, qualified, first_discovery, offer_sent, buyer_accepted, closed_won, paid) with source, channel, and chat_to_call path for same-cohort reporting.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['event_key', 'cohort_type', 'stage'],
      properties: {
        event_key: { type: 'string', minLength: 4, maxLength: 200 },
        cohort_type: { type: 'string', enum: ['outbound', 'inbound'] },
        stage: {
          type: 'string',
          enum: [
            'captured',
            'contacted',
            'replied',
            'responded',
            'qualified',
            'first_discovery',
            'offer_sent',
            'buyer_accepted',
            'closed_won',
            'paid',
          ],
        },
        source: { type: 'string', maxLength: 64 },
        initial_channel: { type: 'string', maxLength: 32 },
        current_channel: { type: 'string', maxLength: 32 },
        transition_path: {
          type: 'string',
          enum: ['direct', 'chat_only', 'call_only', 'chat_to_call'],
        },
        company_id: { type: 'string' },
        contact_id: { type: 'string' },
        deal_id: { type: 'string' },
        estimate_id: { type: 'string' },
        invoice_id: { type: 'string' },
        owner_user_id: { type: 'integer', minimum: 1 },
        campaign_ref: { type: 'string', maxLength: 160 },
        amount: { type: 'number', minimum: 0 },
        metadata: { type: 'object', additionalProperties: true },
        occurred_at: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Record an idempotent sales funnel lifecycle event',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Record a sales lifecycle event',
    });
    if (authError) return authError;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/lifecycle-events`, {
      body: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Recorded lifecycle event "${readString(data['stage']) ?? ''}" (${
        readString(data['event_key']) ?? ''
      }).`,
    );
  },
};

export const getSalesCohortReportTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'analytics', 'cohort', 'funnel', 'reports'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/cohort-report`,
    operationId: 'sales_ops.cohort_report.get',
  },
  tool: {
    name: 'get_sales_cohort_report',
    title: 'Get same-cohort sales funnel and chat-to-call conversion report',
    description:
      'Compute same-cohort conversion rates across outbound or inbound stages with explicit denominators, unique-company first-discovery deduplication, and chat-to-call transition counts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cohort_type: { type: 'string', enum: ['outbound', 'inbound', 'all'] },
        group_by: {
          type: 'string',
          enum: ['source', 'initial_channel', 'transition_path', 'campaign_ref', 'month', 'week'],
        },
        date_from: { type: 'string' },
        date_to: { type: 'string' },
        source: { type: 'string', maxLength: 64 },
        campaign_ref: { type: 'string', maxLength: 160 },
        channel: { type: 'string', maxLength: 32 },
        owner_user_id: { type: 'integer', minimum: 1 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Get same-cohort sales funnel and chat-to-call conversion report',
      ...READ_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Get sales cohort report',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/cohort-report`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const groups = Array.isArray(data['groups']) ? data['groups'] : [];
    return okResult(
      data,
      `Computed sales cohort report across ${groups.length} group(s) (total denominator=${String(
        data['total_denominator'] ?? 0,
      )}, chat_to_call=${String(data['total_chat_to_call'] ?? 0)}).`,
    );
  },
};

// ------------------------------------------------------------------ 5. Unified Failure Queue

export const listDeliveryFailuresTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'ops', 'failures', 'monitoring'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/failures`,
    operationId: 'sales_ops.failures.list',
  },
  tool: {
    name: 'list_delivery_failures',
    title: 'List unified delivery, messaging, webhook, and sync failures',
    description:
      'Inspect open or historical delivery/sync failures across Messaging (WhatsApp/LINE), Sequence Emails, Webhooks, Payment Sync, and Ops Queue.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['open', 'retrying', 'resolved', 'ignored'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List unified delivery and sync failures', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List delivery failures',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/failures`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Found ${String(data['total'] ?? 0)} failure record(s) (${String(data['open_count'] ?? 0)} open).`,
    );
  },
};

export const recordDeliveryFailureTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'ops', 'failures'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/failures`,
    operationId: 'sales_ops.failures.record',
  },
  tool: {
    name: 'record_delivery_failure',
    title: 'Record an operational delivery or sync failure',
    description:
      'Record a delivery, sync, or payment-confirmation failure in the unified workspace failure queue so operators and agents can inspect and recover it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['source_kind', 'error_message'],
      properties: {
        source_kind: {
          type: 'string',
          enum: [
            'messaging_delivery',
            'messaging_webhook',
            'sequence_email',
            'import_job',
            'payment_sync',
            'handoff',
            'webhook',
            'other',
          ],
        },
        external_ref: { type: 'string', maxLength: 200 },
        channel: { type: 'string', maxLength: 32 },
        record_type: { type: 'string', maxLength: 48 },
        record_id: { type: 'string', maxLength: 120 },
        error_code: { type: 'string', maxLength: 80 },
        error_message: { type: 'string', minLength: 1, maxLength: 4000 },
        payload: { type: 'object', additionalProperties: true },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Record an operational delivery or sync failure', ...WRITE_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Record a delivery failure',
    });
    if (authError) return authError;
    const headers = idempotencyHeaders(args);
    const { idempotency_key: _key, ...body } = args ?? {};
    void _key;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/failures`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Recorded failure ${readString(data['id']) ?? ''}.`);
  },
};

export const resolveDeliveryFailureTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'ops', 'failures'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/failures/{failure_id}/resolve`,
    operationId: 'sales_ops.failures.resolve',
  },
  tool: {
    name: 'resolve_delivery_failure',
    title: 'Resolve, ignore, or retry a delivery/sync failure',
    description:
      'Resolve, ignore, or requeue/retry a failure record from the unified delivery failure queue (requeues failed messaging webhooks for sweep replay when action=retry).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['failure_id'],
      properties: {
        failure_id: { type: 'string' },
        action: { type: 'string', enum: ['resolve', 'ignore', 'retry'] },
        note: { type: 'string', maxLength: 2000 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Resolve, ignore, or retry a delivery/sync failure',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Resolve a delivery failure',
    });
    if (authError) return authError;
    const failureId = readString(args?.['failure_id']);
    if (!failureId || !UUID_PATTERN.test(failureId)) {
      return asErrorResult('failure_id must be a valid UUID.');
    }
    const { failure_id: _id, ...body } = args ?? {};
    void _id;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/failures/${failureId}/resolve`, {
      body,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Updated failure ${failureId} status to ${readString(data['status']) ?? 'resolved'}.`,
    );
  },
};

// ------------------------------------------------------------------ 6. P0.1 Parity Tools

export const getSalesLeaderboardTool: McpTool = {
  metadata: {
    resource: 'sales_engagement',
    operation: 'read',
    tags: ['sales', 'leads', 'scoring'],
    httpMethod: 'get',
    httpPath: `${SALES_ENG_BASE}/leaderboard`,
    operationId: 'sales_engagement.leaderboard',
  },
  tool: {
    name: 'get_sales_leaderboard',
    title: 'Get live contact lead-scoring leaderboard',
    description: 'Return top-scored contacts ranked by live 0-100 lead score and band.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        min_score: { type: 'integer', minimum: 0, maximum: 100 },
        band: { type: 'string', enum: ['cold', 'warm', 'hot'] },
        mine: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Get live contact lead-scoring leaderboard', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Get live contact lead-scoring leaderboard',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_ENG_BASE}/leaderboard`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, 'Loaded live contact lead-scoring leaderboard.');
  },
};

export const getContactLeadScoreTool: McpTool = {
  metadata: {
    resource: 'sales_engagement',
    operation: 'read',
    tags: ['sales', 'leads', 'scoring'],
    httpMethod: 'get',
    httpPath: `${SALES_ENG_BASE}/contacts/{contact_id}/score`,
    operationId: 'sales_engagement.contact_score',
  },
  tool: {
    name: 'get_contact_lead_score',
    title: 'Get live lead score for a contact',
    description: 'Read the 0-100 live lead score and buying-signal breakdown for one CRM contact.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['contact_id'],
      properties: {
        contact_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Get live lead score for a contact', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Get live lead score for a contact',
    });
    if (authError) return authError;
    const contactId = readString(args?.['contact_id']);
    if (!contactId || !UUID_PATTERN.test(contactId)) {
      return asErrorResult('contact_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${SALES_ENG_BASE}/contacts/${contactId}/score`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Loaded live lead score for contact ${contactId}.`);
  },
};

export const listPreCallBriefsTool: McpTool = {
  metadata: {
    resource: 'sales_engagement',
    operation: 'read',
    tags: ['sales', 'meetings', 'discovery'],
    httpMethod: 'get',
    httpPath: `${SALES_ENG_BASE}/pre-call-briefs`,
    operationId: 'sales_engagement.pre_call_briefs.list',
  },
  tool: {
    name: 'list_pre_call_briefs',
    title: 'List automated pre-call discovery briefs',
    description:
      'List generated 1-minute pre-call briefs for upcoming booked sales meetings grounded in CRM context.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mine: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List automated pre-call discovery briefs', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List automated pre-call discovery briefs',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_ENG_BASE}/pre-call-briefs`, {
      query: args ?? {},
    });
    const items = unwrapEnvelope(response);
    const list = Array.isArray(items) ? items : [];
    return okResult({ items: list }, `Found ${list.length} pre-call brief(s).`);
  },
};

export const runPreCallBriefsTool: McpTool = {
  metadata: {
    resource: 'sales_engagement',
    operation: 'write',
    tags: ['sales', 'meetings', 'discovery'],
    httpMethod: 'post',
    httpPath: `${SALES_ENG_BASE}/pre-call-briefs/run`,
    operationId: 'sales_engagement.pre_call_briefs.run',
  },
  tool: {
    name: 'run_pre_call_briefs',
    title: 'Generate pre-call briefs for upcoming sales meetings',
    description:
      'Run the workspace pre-call brief generator for booked meetings starting within lead_minutes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        lead_minutes: { type: 'integer', minimum: 5, maximum: 1440 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Generate pre-call briefs for upcoming sales meetings',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Generate pre-call briefs for upcoming sales meetings',
    });
    if (authError) return authError;
    const response = await reqContext.client.post(`${SALES_ENG_BASE}/pre-call-briefs/run`, {
      body: typeof args?.['lead_minutes'] === 'number' ? { lead_minutes: args['lead_minutes'] } : {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, 'Completed pre-call brief generation run.');
  },
};

export const markCalendarMeetingNoShowTool: McpTool = {
  metadata: {
    resource: 'calendar',
    operation: 'write',
    tags: ['sales', 'calendar', 'meetings'],
    httpMethod: 'post',
    httpPath: '/api/v2/calendar/meetings/{meeting_id}/no-show',
    operationId: 'calendar.meetings.no_show',
  },
  tool: {
    name: 'mark_calendar_meeting_no_show',
    title: 'Mark a booked sales meeting as no-show',
    description: 'Mark a calendar booking/meeting as no-show so recovery follow-ups can trigger.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['meeting_id'],
      properties: {
        meeting_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Mark a booked sales meeting as no-show', ...WRITE_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Mark a booked sales meeting as no-show',
    });
    if (authError) return authError;
    const meetingId = readString(args?.['meeting_id']);
    if (!meetingId || !UUID_PATTERN.test(meetingId)) {
      return asErrorResult('meeting_id must be a valid UUID.');
    }
    const response = await reqContext.client.post(`/api/v2/calendar/meetings/${meetingId}/no-show`, {
      body: {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Marked meeting ${meetingId} as no-show.`);
  },
};

export const createEstimateVersionTool: McpTool = {
  metadata: {
    resource: 'estimates',
    operation: 'write',
    tags: ['sales', 'estimates', 'versioning'],
    httpMethod: 'post',
    httpPath: '/api/v2/estimates/{estimate_id}/versions',
    operationId: 'estimates.versions.create',
  },
  tool: {
    name: 'create_estimate_version',
    title: 'Create a new revision version of an Estimate',
    description:
      'Create the next numbered version of an existing Estimate (copying line items and custom fields) while keeping prior sent versions immutable.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['estimate_id'],
      properties: {
        estimate_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Create a new revision version of an Estimate', ...WRITE_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Create a new revision version of an Estimate',
    });
    if (authError) return authError;
    const estimateId = readString(args?.['estimate_id']);
    if (!estimateId || !UUID_PATTERN.test(estimateId)) {
      return asErrorResult('estimate_id must be a valid UUID.');
    }
    const response = await reqContext.client.post(`/api/v2/estimates/${estimateId}/versions`, {
      body: {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Created new Estimate version from ${estimateId}.`);
  },
};

export const listEstimateVersionsTool: McpTool = {
  metadata: {
    resource: 'estimates',
    operation: 'read',
    tags: ['sales', 'estimates', 'versioning'],
    httpMethod: 'get',
    httpPath: '/api/v2/estimates/{estimate_id}/versions',
    operationId: 'estimates.versions.list',
  },
  tool: {
    name: 'list_estimate_versions',
    title: 'List all revision versions of an Estimate',
    description:
      'List the version chain for an Estimate so agents and reps can see which revision was sent or approved.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['estimate_id'],
      properties: {
        estimate_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List all revision versions of an Estimate', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List all revision versions of an Estimate',
    });
    if (authError) return authError;
    const estimateId = readString(args?.['estimate_id']);
    if (!estimateId || !UUID_PATTERN.test(estimateId)) {
      return asErrorResult('estimate_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`/api/v2/estimates/${estimateId}/versions`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Loaded version chain for Estimate ${estimateId}.`);
  },
};

export const updateRecordAssociationLabelsTool: McpTool = {
  metadata: {
    resource: 'associations',
    operation: 'write',
    tags: ['sales', 'associations', 'stakeholders'],
    httpMethod: 'put',
    httpPath: '/api/v2/records/{object_type}/{record_id}/associations/labels',
    operationId: 'associations.labels.update',
  },
  tool: {
    name: 'update_record_association_labels',
    title: 'Update stakeholder role labels on record associations',
    description:
      'Assign or update association labels (such as Champion, Budget Holder, Technical Evaluator, Operations User) between a Deal/Company and associated Contacts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['object_type', 'record_id', 'labels'],
      properties: {
        object_type: { type: 'string' },
        record_id: { type: 'string' },
        labels: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
        },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Update stakeholder role labels on record associations',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Update stakeholder role labels on record associations',
    });
    if (authError) return authError;
    const objectType = readString(args?.['object_type']);
    const recordId = readString(args?.['record_id']);
    if (!objectType || !recordId) {
      return asErrorResult('object_type and record_id are required.');
    }
    const response = await reqContext.client.put(
      `/api/v2/records/${encodeURIComponent(objectType)}/${encodeURIComponent(recordId)}/associations/labels`,
      { body: { labels: Array.isArray(args?.['labels']) ? args['labels'] : [] } },
    );
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Updated association role labels on ${objectType}/${recordId}.`);
  },
};

export const listFormViewsTool: McpTool = {
  metadata: {
    resource: 'form_views',
    operation: 'read',
    tags: ['sales', 'forms', 'inbound'],
    httpMethod: 'get',
    httpPath: '/api/v2/form-views',
    operationId: 'form_views.list',
  },
  tool: {
    name: 'list_form_views',
    title: 'List workspace form views (public inbound & record forms)',
    description:
      'List configured form views in the current workspace. Defaults object_type to "contact" when no target source (object_type, custom_object_id, or view_id) is supplied.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        object_type: { type: 'string' },
        custom_object_id: { type: 'string' },
        view_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List workspace form views', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List workspace form views',
    });
    if (authError) return authError;
    const query: Record<string, unknown> = { ...(args ?? {}) };
    if (!query['object_type'] && !query['custom_object_id'] && !query['view_id']) {
      query['object_type'] = 'contact';
    }
    const response = await reqContext.client.get('/api/v2/form-views', { query });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, 'Loaded workspace form views.');
  },
};

// ------------------------------------------------------------------ 7. P1 Discount Guardrails & Approvals

export const getDiscountGuardrailTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'offers', 'discount', 'approvals'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/discount-guardrails`,
    operationId: 'sales_ops.discount_guardrails.get',
  },
  tool: {
    name: 'get_discount_guardrail',
    title: 'Get workspace discount & margin approval guardrail',
    description:
      'Read workspace discount guardrail thresholds (max_auto_discount_percent, min_margin_percent, block_send_until_approved, approver_user_id) governing Offer Share lock/approval.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Get workspace discount & margin approval guardrail', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Get workspace discount guardrail',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/discount-guardrails`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Workspace discount guardrail: max_auto_discount=${String(
        data['max_auto_discount_percent'] ?? 15,
      )}%, block_send_until_approved=${String(data['block_send_until_approved'] ?? true)}.`,
    );
  },
};

export const updateDiscountGuardrailTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'offers', 'discount', 'approvals'],
    httpMethod: 'put',
    httpPath: `${SALES_OPS_BASE}/discount-guardrails`,
    operationId: 'sales_ops.discount_guardrails.update',
  },
  tool: {
    name: 'update_discount_guardrail',
    title: 'Configure workspace discount & margin approval guardrail',
    description:
      'Set max_auto_discount_percent, optional min_margin_percent, block_send_until_approved, and optional approver_user_id. Offers breaching the guardrail are locked in pending_approval until approved.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        max_auto_discount_percent: { type: 'number', minimum: 0, maximum: 100 },
        min_margin_percent: { type: ['number', 'null'], minimum: 0, maximum: 100 },
        block_send_until_approved: { type: 'boolean' },
        approver_user_id: { type: ['integer', 'null'], minimum: 1 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Configure workspace discount & margin approval guardrail',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Configure workspace discount guardrail',
    });
    if (authError) return authError;
    const response = await reqContext.client.put(`${SALES_OPS_BASE}/discount-guardrails`, {
      body: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Updated discount guardrail (max_auto_discount=${String(data['max_auto_discount_percent'] ?? 15)}%).`,
    );
  },
};

export const approveOfferDiscountTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'offers', 'discount', 'approvals', 'stripe'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/offers/{offer_id}/approve-discount`,
    operationId: 'sales_ops.offers.approve_discount',
  },
  tool: {
    name: 'approve_offer_discount',
    title: 'Approve a locked offer discount and unlock buyer link',
    description:
      'Approve an Offer Share held in pending_approval due to discount/margin guardrails, unlocking the buyer public link and optionally generating the Stripe Checkout URL.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['offer_id'],
      properties: {
        offer_id: { type: 'string' },
        note: { type: 'string', maxLength: 2000 },
        generate_stripe_checkout: { type: 'boolean' },
        stripe_success_url: { type: 'string', maxLength: 1000 },
        stripe_cancel_url: { type: 'string', maxLength: 1000 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Approve a locked offer discount and unlock buyer link',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Approve offer discount',
    });
    if (authError) return authError;
    const offerId = readString(args?.['offer_id']);
    if (!offerId || !UUID_PATTERN.test(offerId)) {
      return asErrorResult('offer_id must be a valid UUID.');
    }
    const { offer_id: _id, ...body } = args ?? {};
    void _id;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/offers/${offerId}/approve-discount`, {
      body,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Approved discount on Offer ${offerId}; status is now ${readString(data['buyer_status']) ?? 'sent'}.`,
    );
  },
};

// ------------------------------------------------------------------ 8. P1 Qualification & SDR->FDE Handoff

export const recordQualificationAndHandoffTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'qualification', 'handoff', 'sdr', 'fde'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/qualifications`,
    operationId: 'sales_ops.qualifications.record',
  },
  tool: {
    name: 'record_qualification_and_handoff',
    title: 'Record structured lead qualification and optional SDR-to-FDE handoff',
    description:
      'Store structured qualification fields (problem, urgency, desired_outcome, blockers, budget_range, decision_process, fit_score, disqualified_reason/deferred_until, next_step). When qualified and handoff_to_user_id is set, transfers Contact/Deal ownership and records the qualified lifecycle event.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['problem'],
      properties: {
        contact_id: { type: 'string' },
        company_id: { type: 'string' },
        deal_id: { type: 'string' },
        problem: { type: 'string', minLength: 1, maxLength: 4000 },
        urgency: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        desired_outcome: { type: 'string', maxLength: 4000 },
        blockers: { type: 'string', maxLength: 4000 },
        budget_range: { type: 'string', maxLength: 160 },
        decision_process: { type: 'string', maxLength: 2000 },
        fit_score: {
          type: 'string',
          enum: ['strong_fit', 'moderate_fit', 'poor_fit', 'disqualified', 'deferred'],
        },
        disqualified_reason: { type: 'string', maxLength: 2000 },
        deferred_until: { type: 'string', description: 'YYYY-MM-DD' },
        next_step: { type: 'string', maxLength: 1000 },
        handoff_to_user_id: { type: 'integer', minimum: 1 },
        source: { type: 'string', maxLength: 64 },
        campaign_ref: { type: 'string', maxLength: 160 },
        channel: { type: 'string', maxLength: 32 },
        cohort_type: { type: 'string', enum: ['outbound', 'inbound'] },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Record structured lead qualification and optional SDR-to-FDE handoff',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Record structured lead qualification',
    });
    if (authError) return authError;
    const headers = idempotencyHeaders(args);
    const { idempotency_key: _key, ...body } = args ?? {};
    void _key;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/qualifications`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Recorded qualification ${readString(data['id']) ?? ''} (fit=${
        readString(data['fit_score']) ?? 'moderate_fit'
      }, owner_transferred=${String(data['owner_transferred'] ?? false)}).`,
    );
  },
};

export const listQualificationsTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'qualification', 'handoff'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/qualifications`,
    operationId: 'sales_ops.qualifications.list',
  },
  tool: {
    name: 'list_qualifications',
    title: 'List structured sales qualification & handoff records',
    description:
      'List qualification records including problem, urgency, fit_score, SDR-to-FDE owner transfer status, and disqualified/deferred reasons.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        deal_id: { type: 'string' },
        contact_id: { type: 'string' },
        fit_score: {
          type: 'string',
          enum: ['strong_fit', 'moderate_fit', 'poor_fit', 'disqualified', 'deferred'],
        },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List structured sales qualifications', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List structured sales qualifications',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/qualifications`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const items = Array.isArray(data['items']) ? data['items'] : [];
    return okResult(data, `Found ${items.length} qualification record(s).`);
  },
};

// ------------------------------------------------------------------ 9. P1 Enterprise Buying Gates

export const getDealBuyingGatesTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'deals', 'enterprise', 'buying_gates'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/deals/{deal_id}/buying-gates`,
    operationId: 'sales_ops.buying_gates.get',
  },
  tool: {
    name: 'get_deal_buying_gates',
    title: 'Get enterprise buying gates checklist for a Deal',
    description:
      'Inspect enterprise buying gates (IT Security, Finance, Legal, Procurement, Executive Sponsor, Technical PoC) and clearance summary for a Deal.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['deal_id'],
      properties: {
        deal_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Get enterprise buying gates checklist for a Deal', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Get enterprise buying gates checklist',
    });
    if (authError) return authError;
    const dealId = readString(args?.['deal_id']);
    if (!dealId || !UUID_PATTERN.test(dealId)) {
      return asErrorResult('deal_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/deals/${dealId}/buying-gates`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Deal ${dealId} buying gates: ${String(data['approved_count'] ?? 0)}/${String(
        data['total'] ?? 0,
      )} cleared (blocked=${String(data['blocked_count'] ?? 0)}).`,
    );
  },
};

export const updateDealBuyingGatesTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'deals', 'enterprise', 'buying_gates'],
    httpMethod: 'put',
    httpPath: `${SALES_OPS_BASE}/deals/{deal_id}/buying-gates`,
    operationId: 'sales_ops.buying_gates.update',
  },
  tool: {
    name: 'update_deal_buying_gates',
    title: 'Upsert enterprise buying gates checklist for a Deal',
    description:
      'Create or update IT Security, Finance, Legal, Procurement, Executive Sponsor, Technical PoC, or custom buying gates with stakeholder links, due dates, and blocker notes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['deal_id', 'gates'],
      properties: {
        deal_id: { type: 'string' },
        gates: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['gate_key', 'label'],
            properties: {
              gate_key: {
                type: 'string',
                enum: [
                  'it_security',
                  'finance',
                  'legal',
                  'procurement',
                  'executive_sponsor',
                  'technical_poc',
                  'custom',
                ],
              },
              label: { type: 'string', minLength: 1, maxLength: 160 },
              status: {
                type: 'string',
                enum: ['not_started', 'in_review', 'blocked', 'approved', 'waived'],
              },
              stakeholder_contact_id: { type: 'string' },
              stakeholder_name: { type: 'string', maxLength: 200 },
              owner_user_id: { type: 'integer', minimum: 1 },
              due_date: { type: 'string', description: 'YYYY-MM-DD' },
              blocker_note: { type: 'string', maxLength: 2000 },
            },
          },
        },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Upsert enterprise buying gates checklist for a Deal',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Upsert enterprise buying gates checklist',
    });
    if (authError) return authError;
    const dealId = readString(args?.['deal_id']);
    if (!dealId || !UUID_PATTERN.test(dealId)) {
      return asErrorResult('deal_id must be a valid UUID.');
    }
    const { deal_id: _id, ...body } = args ?? {};
    void _id;
    const response = await reqContext.client.put(`${SALES_OPS_BASE}/deals/${dealId}/buying-gates`, {
      body,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Updated buying gates for Deal ${dealId}: ${String(data['approved_count'] ?? 0)}/${String(
        data['total'] ?? 0,
      )} cleared (all_cleared=${String(data['all_cleared'] ?? false)}).`,
    );
  },
};

// ------------------------------------------------------------------ 10. P1 Assisted Social Interactions

export const logSocialInteractionTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'social', 'linkedin', 'instagram', 'outbound', 'inbound'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/social-interactions`,
    operationId: 'sales_ops.social_interactions.log',
  },
  tool: {
    name: 'log_social_interaction',
    title: 'Log a human-assisted LinkedIn, Instagram, X, or WhatsApp interaction',
    description:
      'Persist a social DM, comment reply, connection request, or post engagement in Sanka CRM and automatically record its matching sales lifecycle event for cohort reporting.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['platform', 'interaction_kind', 'direction', 'content_excerpt'],
      properties: {
        platform: { type: 'string', enum: ['linkedin', 'instagram', 'x', 'whatsapp', 'other'] },
        interaction_kind: {
          type: 'string',
          enum: [
            'dm_sent',
            'dm_received',
            'comment_reply',
            'comment_received',
            'connection_request',
            'post_engagement',
          ],
        },
        direction: { type: 'string', enum: ['outbound', 'inbound'] },
        contact_id: { type: 'string' },
        company_id: { type: 'string' },
        deal_id: { type: 'string' },
        external_handle: { type: 'string', maxLength: 160 },
        external_profile_url: { type: 'string', maxLength: 1000 },
        external_post_url: { type: 'string', maxLength: 1000 },
        content_excerpt: { type: 'string', minLength: 1, maxLength: 4000 },
        source: { type: 'string', maxLength: 64 },
        campaign_ref: { type: 'string', maxLength: 160 },
        cohort_type: { type: 'string', enum: ['outbound', 'inbound'] },
        occurred_at: { type: 'string' },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Log a human-assisted LinkedIn, Instagram, X, or WhatsApp interaction',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Log social interaction',
    });
    if (authError) return authError;
    const headers = idempotencyHeaders(args);
    const { idempotency_key: _key, ...body } = args ?? {};
    void _key;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/social-interactions`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Logged ${readString(data['platform']) ?? 'social'} ${
        readString(data['interaction_kind']) ?? 'interaction'
      } (${readString(data['id']) ?? ''}).`,
    );
  },
};

export const listSocialInteractionsTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'social', 'linkedin', 'instagram'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/social-interactions`,
    operationId: 'sales_ops.social_interactions.list',
  },
  tool: {
    name: 'list_social_interactions',
    title: 'List logged LinkedIn, Instagram, X, and WhatsApp social interactions',
    description: 'List persisted social interactions filtered by platform, contact_id, or deal_id.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        platform: { type: 'string', enum: ['linkedin', 'instagram', 'x', 'whatsapp', 'other'] },
        contact_id: { type: 'string' },
        deal_id: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List logged social interactions', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List logged social interactions',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/social-interactions`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const items = Array.isArray(data['items']) ? data['items'] : [];
    return okResult(data, `Found ${items.length} social interaction(s).`);
  },
};

export const salesOpsTools: McpTool[] = [
  resolveOrUpsertContactTool,
  createOfferShareTool,
  listOfferSharesTool,
  getOfferShareTool,
  createOfferStripeCheckoutTool,
  executeDealHandoffTool,
  listDealHandoffsTool,
  getDealHandoffTool,
  recordSalesLifecycleEventTool,
  getSalesCohortReportTool,
  listDeliveryFailuresTool,
  recordDeliveryFailureTool,
  resolveDeliveryFailureTool,
  getSalesLeaderboardTool,
  getContactLeadScoreTool,
  listPreCallBriefsTool,
  runPreCallBriefsTool,
  markCalendarMeetingNoShowTool,
  createEstimateVersionTool,
  listEstimateVersionsTool,
  updateRecordAssociationLabelsTool,
  listFormViewsTool,
  getDiscountGuardrailTool,
  updateDiscountGuardrailTool,
  approveOfferDiscountTool,
  recordQualificationAndHandoffTool,
  listQualificationsTool,
  getDealBuyingGatesTool,
  updateDealBuyingGatesTool,
  logSocialInteractionTool,
  listSocialInteractionsTool,
  ...salesPublishingTools,
];
