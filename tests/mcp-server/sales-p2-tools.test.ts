import {
  attributeCampaignLeadTool,
  connectSocialPublishingAccountTool,
  createSalesCampaignTool,
  draftSocialPostTool,
  getCampaignAttributionTool,
  listSalesCampaignsTool,
  listSocialPostsTool,
  listSocialPublishingAccountsTool,
  publishSocialPostTool,
  reviewSocialPostTool,
} from '../../packages/mcp-server/src/sales-publishing-tools';
import { validateToolArguments } from '../../packages/mcp-server/src/tool-argument-validator';
import { envelope, sendThroughSDK } from './crm/helpers';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

describe('sales P2 social publishing & campaign attribution MCP tools HTTP boundary', () => {
  test('create_sales_campaign forwards Idempotency-Key and strips it from body', async () => {
    const args = {
      name: 'Q2 Distributor Approval Pilot',
      slug: 'q2-distributor-pilot',
      objective: 'lead_generation',
      target_url: 'https://client.example/pilot',
      utm_source: 'instagram',
      idempotency_key: 'camp-q2-pilot-001',
    };
    expect(validateToolArguments({ mcpTool: createSalesCampaignTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: createSalesCampaignTool,
      args,
      responses: [
        envelope({
          id: UUID_1,
          name: 'Q2 Distributor Approval Pilot',
          slug: 'q2-distributor-pilot',
        }),
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url).toContain('/api/v2/sales-ops/campaigns');
    expect(requests[0]!.headers?.['idempotency-key']).toBe('camp-q2-pilot-001');
    expect(requests[0]!.body).not.toHaveProperty('idempotency_key');
  });

  test('draft_social_post and publish_social_post forward Idempotency-Key', async () => {
    const draftArgs = {
      campaign_id: UUID_1,
      social_account_id: UUID_2,
      platform: 'instagram',
      title: '1-Day Purchase Approval Pilot',
      body: 'Cut warehouse PO approvals from 5 days to 1 business day. DM PILOT for our 1-pager.',
      approval_required: true,
      idempotency_key: 'draft-ig-001',
    };
    expect(validateToolArguments({ mcpTool: draftSocialPostTool, args: draftArgs })).toBeUndefined();

    const draftRun = await sendThroughSDK({
      tool: draftSocialPostTool,
      args: draftArgs,
      responses: [
        envelope({
          id: UUID_3,
          platform: 'instagram',
          status: 'pending_approval',
          tracking_code: 'sp_abc123456789',
        }),
      ],
    });
    expect(draftRun.result.isError).toBeFalsy();
    expect(draftRun.requests[0]!.headers?.['idempotency-key']).toBe('draft-ig-001');
    expect(draftRun.requests[0]!.body).not.toHaveProperty('idempotency_key');

    const publishArgs = {
      post_id: UUID_3,
      external_post_id: 'ig_media_98765',
      external_post_url: 'https://instagram.com/p/abc123',
      idempotency_key: 'pub-ig-001',
    };
    expect(validateToolArguments({ mcpTool: publishSocialPostTool, args: publishArgs })).toBeUndefined();

    const pubRun = await sendThroughSDK({
      tool: publishSocialPostTool,
      args: publishArgs,
      responses: [
        envelope({
          id: UUID_3,
          status: 'published',
          external_post_url: 'https://instagram.com/p/abc123',
        }),
      ],
    });
    expect(pubRun.result.isError).toBeFalsy();
    expect(pubRun.requests[0]!.method).toBe('POST');
    expect(pubRun.requests[0]!.url).toContain(`/api/v2/sales-ops/social-posts/${UUID_3}/publish`);
    expect(pubRun.requests[0]!.headers?.['idempotency-key']).toBe('pub-ig-001');
  });

  test('attribute_campaign_lead sends Idempotency-Key and links tracking_code to contact/deal', async () => {
    const args = {
      tracking_code: 'sp_abc123456789',
      contact_id: UUID_1,
      deal_id: UUID_2,
      channel: 'instagram',
      event_kind: 'dm',
      idempotency_key: 'attr-dm-001',
    };
    expect(validateToolArguments({ mcpTool: attributeCampaignLeadTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: attributeCampaignLeadTool,
      args,
      responses: [
        envelope({
          id: UUID_3,
          campaign_id: UUID_1,
          event_kind: 'dm',
          lifecycle_event_id: UUID_2,
        }),
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url).toContain('/api/v2/sales-ops/campaigns/attribute');
    expect(requests[0]!.headers?.['idempotency-key']).toBe('attr-dm-001');
  });

  test.each([
    {
      name: 'list_sales_campaigns',
      tool: listSalesCampaignsTool,
      args: { status: 'active' },
      method: 'GET',
      path: '/api/v2/sales-ops/campaigns',
      res: { items: [], total: 0 },
    },
    {
      name: 'get_campaign_attribution',
      tool: getCampaignAttributionTool,
      args: { campaign_id: UUID_1 },
      method: 'GET',
      path: `/api/v2/sales-ops/campaigns/${UUID_1}/attribution`,
      res: { posts_total: 1, posts_published: 1, clicks: 12, leads_captured: 3 },
    },
    {
      name: 'connect_social_publishing_account',
      tool: connectSocialPublishingAccountTool,
      args: {
        platform: 'linkedin',
        provider_mode: 'manual_assisted',
        account_name: 'PT Implementasi Official',
        handle: '@pt-implementasi',
      },
      method: 'POST',
      path: '/api/v2/sales-ops/social-accounts',
      res: { id: UUID_1, platform: 'linkedin', account_name: 'PT Implementasi Official' },
    },
    {
      name: 'list_social_publishing_accounts',
      tool: listSocialPublishingAccountsTool,
      args: { platform: 'linkedin' },
      method: 'GET',
      path: '/api/v2/sales-ops/social-accounts',
      res: { items: [], total: 0 },
    },
    {
      name: 'list_social_posts',
      tool: listSocialPostsTool,
      args: { campaign_id: UUID_1, status: 'pending_approval' },
      method: 'GET',
      path: '/api/v2/sales-ops/social-posts',
      res: { items: [], total: 0 },
    },
    {
      name: 'review_social_post',
      tool: reviewSocialPostTool,
      args: { post_id: UUID_1, decision: 'approve', note: 'Approved by Marketing Manager' },
      method: 'POST',
      path: `/api/v2/sales-ops/social-posts/${UUID_1}/review`,
      res: { id: UUID_1, status: 'approved' },
    },
  ])('$name sends expected $method $path', async ({ tool, args, method, path, res }) => {
    expect(validateToolArguments({ mcpTool: tool, args })).toBeUndefined();
    const { result, requests } = await sendThroughSDK({
      tool,
      args,
      responses: [envelope(res)],
    });
    expect(result.isError).toBeFalsy();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe(method);
    expect(requests[0]!.url).toContain(path);
  });
});
