// Hand-written MCP tools for P2 Multi-Tenant Social Publishing & Campaign Attribution:
// Agent -> draft_social_post -> review_social_post (Marketing/Sales Manager approval)
// -> publish_social_post -> attribute_campaign_lead -> get_campaign_attribution.
import { readRecord, readString } from './tool-factories';
import { requireAuthentication } from './tool-auth';
import { asErrorResult, McpTool, ToolCallResult } from './types';

const SALES_OPS_BASE = '/api/v2/sales-ops';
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

const PUBLISH_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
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

export const createSalesCampaignTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'campaigns', 'social', 'attribution'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/campaigns`,
    operationId: 'sales_ops.campaigns.create',
  },
  tool: {
    name: 'create_sales_campaign',
    title: 'Create a workspace sales/marketing campaign with UTM defaults',
    description:
      'Create a multi-tenant client campaign optionally tied to an Offer Share and target URL so social posts and inbound leads carry consistent UTM campaign attribution.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 200 },
        slug: { type: 'string', maxLength: 120 },
        objective: {
          type: 'string',
          enum: [
            'lead_generation',
            'offer_promotion',
            'product_launch',
            'event_registration',
            'brand_awareness',
          ],
        },
        offer_share_id: { type: 'string' },
        target_url: { type: 'string', maxLength: 1000 },
        utm_source: { type: 'string', maxLength: 80 },
        utm_medium: { type: 'string', maxLength: 80 },
        utm_campaign: { type: 'string', maxLength: 120 },
        status: { type: 'string', enum: ['draft', 'active', 'paused', 'completed'] },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Create a workspace sales/marketing campaign with UTM defaults',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Create a workspace sales/marketing campaign',
    });
    if (authError) return authError;
    const headers = idempotencyHeaders(args);
    const { idempotency_key: _key, ...body } = args ?? {};
    void _key;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/campaigns`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Created campaign "${readString(data['name']) ?? ''}" (slug=${readString(data['slug']) ?? ''}).`,
    );
  },
};

export const listSalesCampaignsTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'campaigns', 'social', 'attribution'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/campaigns`,
    operationId: 'sales_ops.campaigns.list',
  },
  tool: {
    name: 'list_sales_campaigns',
    title: 'List workspace sales/marketing campaigns',
    description: 'List client sales/marketing campaigns in the current workspace.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['draft', 'active', 'paused', 'completed'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List workspace sales/marketing campaigns', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List workspace sales/marketing campaigns',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/campaigns`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const items = Array.isArray(data['items']) ? data['items'] : [];
    return okResult(data, `Found ${items.length} campaign(s).`);
  },
};

export const getCampaignAttributionTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'campaigns', 'attribution', 'analytics'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/campaigns/{campaign_id}/attribution`,
    operationId: 'sales_ops.campaigns.attribution',
  },
  tool: {
    name: 'get_campaign_attribution',
    title: 'Get campaign publishing metrics and CRM funnel attribution ROI',
    description:
      'Inspect published post counts, impressions, clicks, DMs, leads captured, unique attributed contacts/deals, and closed-won/paid revenue for one campaign.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['campaign_id'],
      properties: {
        campaign_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Get campaign publishing metrics and CRM funnel attribution ROI',
      ...READ_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Get campaign attribution ROI',
    });
    if (authError) return authError;
    const campaignId = readString(args?.['campaign_id']);
    if (!campaignId || !UUID_PATTERN.test(campaignId)) {
      return asErrorResult('campaign_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/campaigns/${campaignId}/attribution`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Campaign ${campaignId}: posts=${String(data['posts_published'] ?? 0)}/${String(
        data['posts_total'] ?? 0,
      )}, clicks=${String(data['clicks'] ?? 0)}, leads=${String(data['leads_captured'] ?? 0)}.`,
    );
  },
};

export const connectSocialPublishingAccountTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'social', 'publishing', 'channels'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/social-accounts`,
    operationId: 'sales_ops.social_accounts.connect',
  },
  tool: {
    name: 'connect_social_publishing_account',
    title: 'Connect a workspace BYOK, OAuth, or assisted social publishing account',
    description:
      'Register a client-scoped social publishing account (Instagram, LinkedIn, X, Facebook, Zernio/Buffer BYOK webhook, or manual assisted) inside the current workspace.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['platform', 'account_name'],
      properties: {
        platform: {
          type: 'string',
          enum: ['instagram', 'linkedin', 'x', 'facebook', 'zernio', 'buffer', 'custom'],
        },
        provider_mode: {
          type: 'string',
          enum: ['direct_oauth', 'byok_webhook', 'manual_assisted'],
        },
        account_name: { type: 'string', minLength: 1, maxLength: 200 },
        external_account_id: { type: 'string', maxLength: 200 },
        handle: { type: 'string', maxLength: 160 },
        webhook_url: { type: 'string', maxLength: 1000 },
        webhook_secret: { type: 'string', maxLength: 500 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Connect a workspace social publishing account',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Connect a workspace social publishing account',
    });
    if (authError) return authError;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/social-accounts`, {
      body: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Connected ${readString(data['platform']) ?? 'social'} account "${
        readString(data['account_name']) ?? ''
      }".`,
    );
  },
};

export const listSocialPublishingAccountsTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'social', 'publishing', 'channels'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/social-accounts`,
    operationId: 'sales_ops.social_accounts.list',
  },
  tool: {
    name: 'list_social_publishing_accounts',
    title: 'List connected workspace social publishing accounts',
    description: 'List client-scoped social publishing accounts configured in this workspace.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        platform: {
          type: 'string',
          enum: ['instagram', 'linkedin', 'x', 'facebook', 'zernio', 'buffer', 'custom'],
        },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List workspace social publishing accounts', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List workspace social publishing accounts',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/social-accounts`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const items = Array.isArray(data['items']) ? data['items'] : [];
    return okResult(data, `Found ${items.length} social publishing account(s).`);
  },
};

export const draftSocialPostTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'social', 'publishing', 'campaigns'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/social-posts`,
    operationId: 'sales_ops.social_posts.draft',
  },
  tool: {
    name: 'draft_social_post',
    title: 'Draft a campaign social post with auto UTM tracking link and approval gate',
    description:
      'Create a social post bound to a workspace campaign (and optional Offer Share/account), automatically generating a unique tracking_code and UTM tracking_url. Held in pending_approval when approval_required=true.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['campaign_id', 'platform', 'body'],
      properties: {
        campaign_id: { type: 'string' },
        social_account_id: { type: 'string' },
        offer_share_id: { type: 'string' },
        platform: {
          type: 'string',
          enum: ['instagram', 'linkedin', 'x', 'facebook', 'zernio', 'buffer', 'custom'],
        },
        title: { type: 'string', maxLength: 240 },
        body: { type: 'string', minLength: 1, maxLength: 5000 },
        media_urls: { type: 'array', items: { type: 'string' }, maxItems: 10 },
        cta_url: { type: 'string', maxLength: 1000 },
        approval_required: { type: 'boolean' },
        scheduled_for: { type: 'string' },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Draft a campaign social post with auto UTM tracking link',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Draft a campaign social post',
    });
    if (authError) return authError;
    const campaignId = readString(args?.['campaign_id']);
    if (!campaignId || !UUID_PATTERN.test(campaignId)) {
      return asErrorResult('campaign_id must be a valid UUID.');
    }
    const headers = idempotencyHeaders(args);
    const { idempotency_key: _key, ...body } = args ?? {};
    void _key;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/social-posts`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Drafted ${readString(data['platform']) ?? 'social'} post ${readString(data['id']) ?? ''} (status=${
        readString(data['status']) ?? 'pending_approval'
      }, tracking_code=${readString(data['tracking_code']) ?? ''}).`,
    );
  },
};

export const listSocialPostsTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'read',
    tags: ['sales', 'social', 'publishing', 'campaigns'],
    httpMethod: 'get',
    httpPath: `${SALES_OPS_BASE}/social-posts`,
    operationId: 'sales_ops.social_posts.list',
  },
  tool: {
    name: 'list_social_posts',
    title: 'List workspace social posts across approval and publish states',
    description:
      'List drafted, pending_approval, approved, published, or failed social posts filtered by campaign_id, platform, or status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        campaign_id: { type: 'string' },
        platform: {
          type: 'string',
          enum: ['instagram', 'linkedin', 'x', 'facebook', 'zernio', 'buffer', 'custom'],
        },
        status: {
          type: 'string',
          enum: [
            'draft',
            'pending_approval',
            'approved',
            'scheduled',
            'publishing',
            'published',
            'failed',
            'rejected',
          ],
        },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List workspace social posts', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List workspace social posts',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${SALES_OPS_BASE}/social-posts`, {
      query: args ?? {},
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const items = Array.isArray(data['items']) ? data['items'] : [];
    return okResult(data, `Found ${items.length} social post(s).`);
  },
};

export const reviewSocialPostTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'social', 'publishing', 'approvals'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/social-posts/{post_id}/review`,
    operationId: 'sales_ops.social_posts.review',
  },
  tool: {
    name: 'review_social_post',
    title: 'Approve or reject a drafted social post before publishing',
    description:
      'Approve or reject a pending_approval social post. Rejecting requires a note explaining requested changes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['post_id', 'decision'],
      properties: {
        post_id: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'reject'] },
        note: { type: 'string', maxLength: 2000 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Approve or reject a drafted social post before publishing',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Review a drafted social post',
    });
    if (authError) return authError;
    const postId = readString(args?.['post_id']);
    if (!postId || !UUID_PATTERN.test(postId)) {
      return asErrorResult('post_id must be a valid UUID.');
    }
    const { post_id: _id, ...body } = args ?? {};
    void _id;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/social-posts/${postId}/review`, {
      body,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Reviewed social post ${postId}: status is now ${readString(data['status']) ?? 'updated'}.`,
    );
  },
};

export const publishSocialPostTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'social', 'publishing', 'campaigns'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/social-posts/{post_id}/publish`,
    operationId: 'sales_ops.social_posts.publish',
  },
  tool: {
    name: 'publish_social_post',
    title: 'Publish an approved social post via BYOK webhook or assisted confirmation',
    description:
      'Publish an approved social post (blocks with 403 if approval_required=true and post is not approved). Dispatches BYOK webhook when configured, stores external_post_id/url in Sanka, and logs dispatch failures into the unified failure queue.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['post_id'],
      properties: {
        post_id: { type: 'string' },
        external_post_id: { type: 'string', maxLength: 200 },
        external_post_url: { type: 'string', maxLength: 1000 },
        force_manual_confirmation: { type: 'boolean' },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Publish an approved social post',
      ...PUBLISH_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Publish an approved social post',
    });
    if (authError) return authError;
    const postId = readString(args?.['post_id']);
    if (!postId || !UUID_PATTERN.test(postId)) {
      return asErrorResult('post_id must be a valid UUID.');
    }
    const headers = idempotencyHeaders(args);
    const { post_id: _id, idempotency_key: _key, ...body } = args ?? {};
    void _id;
    void _key;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/social-posts/${postId}/publish`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Published social post ${postId}: ${
        readString(data['external_post_url']) ?? readString(data['tracking_url']) ?? ''
      }`,
    );
  },
};

export const attributeCampaignLeadTool: McpTool = {
  metadata: {
    resource: 'sales_ops',
    operation: 'write',
    tags: ['sales', 'campaigns', 'attribution', 'inbound'],
    httpMethod: 'post',
    httpPath: `${SALES_OPS_BASE}/campaigns/attribute`,
    operationId: 'sales_ops.campaigns.attribute',
  },
  tool: {
    name: 'attribute_campaign_lead',
    title: 'Attribute an inbound click, DM, comment, or lead to a campaign/post',
    description:
      'Link an inbound event or CRM Contact/Deal back to a campaign_id, post_id, or tracking_code, updating post metrics and recording a sales_lifecycle_events row for cohort reporting.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        campaign_id: { type: 'string' },
        post_id: { type: 'string' },
        tracking_code: { type: 'string', maxLength: 64 },
        contact_id: { type: 'string' },
        company_id: { type: 'string' },
        deal_id: { type: 'string' },
        channel: { type: 'string', maxLength: 32 },
        event_kind: {
          type: 'string',
          enum: ['click', 'comment', 'dm', 'form_submit', 'lead_captured'],
        },
        external_ref: { type: 'string', maxLength: 200 },
        metadata: { type: 'object', additionalProperties: true },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Attribute an inbound click, DM, comment, or lead to a campaign/post',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Attribute an inbound lead to a campaign',
    });
    if (authError) return authError;
    const headers = idempotencyHeaders(args);
    const { idempotency_key: _key, ...body } = args ?? {};
    void _key;
    const response = await reqContext.client.post(`${SALES_OPS_BASE}/campaigns/attribute`, {
      body,
      ...(headers ? { headers } : {}),
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(
      data,
      `Attributed ${readString(data['event_kind']) ?? 'lead'} to campaign ${
        readString(data['campaign_id']) ?? ''
      }.`,
    );
  },
};

export const salesPublishingTools: McpTool[] = [
  createSalesCampaignTool,
  listSalesCampaignsTool,
  getCampaignAttributionTool,
  connectSocialPublishingAccountTool,
  listSocialPublishingAccountsTool,
  draftSocialPostTool,
  listSocialPostsTool,
  reviewSocialPostTool,
  publishSocialPostTool,
  attributeCampaignLeadTool,
];
