import {
  discoverLeadIntelAccountsTool,
  handoffLeadIntelOutreachTool,
  listLeadIntelAccountsTool,
  updateLeadIntelBantTool,
} from '../../packages/mcp-server/src/lead-intelligence-tools';
import {
  listMessagingChannelsTool,
  sendMessagingThreadMessageTool,
} from '../../packages/mcp-server/src/messaging-channel-tools';
import {
  createEstimateVersionTool,
  createOfferShareTool,
  executeDealHandoffTool,
  getSalesCohortReportTool,
  listDeliveryFailuresTool,
  listFormViewsTool,
  resolveDeliveryFailureTool,
  resolveOrUpsertContactTool,
} from '../../packages/mcp-server/src/sales-ops-tools';
import { validateToolArguments } from '../../packages/mcp-server/src/tool-argument-validator';
import { envelope, sendThroughSDK } from './crm/helpers';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

describe('sales P0 MCP tools HTTP boundary', () => {
  test('resolve_or_upsert_contact forwards Idempotency-Key and strips it from body', async () => {
    const args = {
      email: 'rina@distributor.id',
      phone: '+628123456789',
      external_channel: 'whatsapp',
      source: 'inbound_wa',
      idempotency_key: 'resolve-rina-wa-001',
    };
    expect(validateToolArguments({ mcpTool: resolveOrUpsertContactTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: resolveOrUpsertContactTool,
      args,
      responses: [
        envelope({
          contact_id: UUID_1,
          created: false,
          matched_by: 'email',
          owner_conflict: true,
          owner_preserved: true,
        }),
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url).toContain('/api/v2/sales-ops/contacts/resolve');
    expect(requests[0]!.headers?.['idempotency-key']).toBe('resolve-rina-wa-001');
    expect(requests[0]!.body).toMatchObject({
      email: 'rina@distributor.id',
      external_channel: 'whatsapp',
    });
    expect(requests[0]!.body).not.toHaveProperty('idempotency_key');
    expect(result.structuredContent).toMatchObject({
      contact_id: UUID_1,
      owner_preserved: true,
    });
  });

  test('create_offer_share posts versioned offer with Stripe checkout and Idempotency-Key', async () => {
    const args = {
      estimate_id: UUID_1,
      deal_id: UUID_2,
      include_stripe_checkout: true,
      deposit_percent: 30,
      idempotency_key: 'offer-share-v2-001',
    };
    expect(validateToolArguments({ mcpTool: createOfferShareTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: createOfferShareTool,
      args,
      responses: [
        envelope({
          id: UUID_3,
          estimate_id: UUID_1,
          estimate_version: 2,
          public_url: 'https://app.sanka.com/offers/tok123',
          stripe_checkout_url: 'https://checkout.stripe.com/c/pay/cs_test_123',
          buyer_status: 'sent',
          payment_status: 'pending',
        }),
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url).toContain('/api/v2/sales-ops/offers');
    expect(requests[0]!.headers?.['idempotency-key']).toBe('offer-share-v2-001');
    expect(result.structuredContent).toMatchObject({
      estimate_version: 2,
      payment_status: 'pending',
    });
  });

  test('execute_deal_handoff posts pilot success metrics and forwards Idempotency-Key', async () => {
    const args = {
      deal_id: UUID_1,
      estimate_id: UUID_2,
      agreed_scope: 'Pilot approval workflow for Warehouse 1',
      deliverables: ['Configure approval matrix', 'Train Finance team'],
      success_metrics: [
        { name: 'Median approval time', baseline: '5 days', target: '1 business day', unit: 'days' },
      ],
      idempotency_key: 'handoff-deal-001',
    };
    expect(validateToolArguments({ mcpTool: executeDealHandoffTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: executeDealHandoffTool,
      args,
      responses: [
        envelope({
          id: UUID_3,
          deal_id: UUID_1,
          project_id: UUID_2,
          task_ids: [UUID_1],
          invoice_id: UUID_3,
          deal_stage_closed_won: true,
          invoice_paid: false,
        }),
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url).toContain('/api/v2/sales-ops/handoffs');
    expect(requests[0]!.headers?.['idempotency-key']).toBe('handoff-deal-001');
    expect(result.structuredContent).toMatchObject({
      deal_stage_closed_won: true,
      invoice_paid: false,
    });
  });

  test('get_sales_cohort_report passes cohort_type and group_by query params', async () => {
    const args = { cohort_type: 'inbound', group_by: 'transition_path' };
    expect(validateToolArguments({ mcpTool: getSalesCohortReportTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: getSalesCohortReportTool,
      args,
      responses: [
        envelope({
          cohort_type: 'inbound',
          group_by: 'transition_path',
          total_denominator: 12,
          total_chat_to_call: 4,
          groups: [],
        }),
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('GET');
    expect(requests[0]!.url).toContain('/api/v2/sales-ops/cohort-report');
    expect(requests[0]!.url).toContain('cohort_type=inbound');
    expect(requests[0]!.url).toContain('group_by=transition_path');
  });

  test.each([
    {
      name: 'list_lead_intel_accounts',
      tool: listLeadIntelAccountsTool,
      args: { temperature: 'hot', limit: 10 },
      method: 'GET',
      path: '/api/v2/lead-intelligence/accounts',
      res: { items: [] },
    },
    {
      name: 'discover_lead_intel_accounts',
      tool: discoverLeadIntelAccountsTool,
      args: { query: 'Indonesian distributors', limit: 5 },
      method: 'POST',
      path: '/api/v2/lead-intelligence/accounts/discover',
      res: { discovered: 2 },
    },
    {
      name: 'update_lead_intel_bant',
      tool: updateLeadIntelBantTool,
      args: { account_id: UUID_1, budget: true, authority: true, need: true, timeline: true },
      method: 'PUT',
      path: `/api/v2/lead-intelligence/accounts/${UUID_1}/bant`,
      res: { id: UUID_1, bant_passed: true },
    },
    {
      name: 'handoff_lead_intel_outreach',
      tool: handoffLeadIntelOutreachTool,
      args: { account_id: UUID_1, sequence_id: UUID_2 },
      method: 'POST',
      path: `/api/v2/lead-intelligence/accounts/${UUID_1}/handoff-outreach`,
      res: { enrolled: true },
    },
    {
      name: 'list_messaging_channels',
      tool: listMessagingChannelsTool,
      args: {},
      method: 'GET',
      path: '/api/v2/workspace/messaging/channels',
      res: { channels: [] },
    },
    {
      name: 'send_messaging_thread_message',
      tool: sendMessagingThreadMessageTool,
      args: { thread_id: UUID_1, kind: 'text', text: 'Here is our offer v2 link' },
      method: 'POST',
      path: `/api/v2/workspace/messaging/threads/${UUID_1}/messages`,
      res: { status: 'sent' },
    },
    {
      name: 'create_estimate_version',
      tool: createEstimateVersionTool,
      args: { estimate_id: UUID_1 },
      method: 'POST',
      path: `/api/v2/estimates/${UUID_1}/versions`,
      res: { id: UUID_2, version: 2 },
    },
    {
      name: 'list_delivery_failures',
      tool: listDeliveryFailuresTool,
      args: { status: 'open' },
      method: 'GET',
      path: '/api/v2/sales-ops/failures',
      res: { items: [], open_count: 0, total: 0 },
    },
    {
      name: 'resolve_delivery_failure',
      tool: resolveDeliveryFailureTool,
      args: { failure_id: UUID_1, action: 'retry', note: 'Replaying webhook' },
      method: 'POST',
      path: `/api/v2/sales-ops/failures/${UUID_1}/resolve`,
      res: { id: UUID_1, status: 'retrying' },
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

  test('list_form_views defaults object_type to contact when called without arguments', async () => {
    expect(validateToolArguments({ mcpTool: listFormViewsTool, args: {} })).toBeUndefined();
    const { result, requests } = await sendThroughSDK({
      tool: listFormViewsTool,
      args: {},
      responses: [envelope({ items: [] })],
    });
    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('GET');
    expect(requests[0]!.url).toContain('/api/v2/form-views');
    expect(requests[0]!.url).toContain('object_type=contact');
  });
});
