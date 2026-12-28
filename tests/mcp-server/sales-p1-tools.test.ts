import {
  approveOfferDiscountTool,
  createOfferShareTool,
  getDealBuyingGatesTool,
  getDiscountGuardrailTool,
  listQualificationsTool,
  listSocialInteractionsTool,
  logSocialInteractionTool,
  recordQualificationAndHandoffTool,
  updateDealBuyingGatesTool,
  updateDiscountGuardrailTool,
} from '../../packages/mcp-server/src/sales-ops-tools';
import { createSalesSequenceTool } from '../../packages/mcp-server/src/sales-sequences-tools';
import { validateToolArguments } from '../../packages/mcp-server/src/tool-argument-validator';
import { envelope, sendThroughSDK } from './crm/helpers';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

describe('sales P1 MCP tools HTTP boundary', () => {
  test('create_offer_share accepts discount_percent and margin_percent for guardrail enforcement', async () => {
    const args = {
      estimate_id: UUID_1,
      deal_id: UUID_2,
      discount_percent: 22.5,
      margin_percent: 38,
      idempotency_key: 'offer-discount-001',
    };
    expect(validateToolArguments({ mcpTool: createOfferShareTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: createOfferShareTool,
      args,
      responses: [
        envelope({
          id: UUID_3,
          estimate_id: UUID_1,
          estimate_version: 1,
          buyer_status: 'pending_approval',
          approval_required: true,
          discount_percent: 22.5,
          margin_percent: 38,
          public_url: 'https://app.sanka.com/offers/locked123',
        }),
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.headers?.['idempotency-key']).toBe('offer-discount-001');
    expect(requests[0]!.body).toMatchObject({ discount_percent: 22.5, margin_percent: 38 });
    expect(result.structuredContent).toMatchObject({
      buyer_status: 'pending_approval',
      approval_required: true,
    });
  });

  test('record_qualification_and_handoff forwards Idempotency-Key and strips it from body', async () => {
    const args = {
      contact_id: UUID_1,
      deal_id: UUID_2,
      problem: 'PO approval takes 5 business days across warehouse branches',
      urgency: 'high',
      desired_outcome: 'Median approval time under 1 business day',
      fit_score: 'strong_fit',
      handoff_to_user_id: 42,
      next_step: 'Schedule discovery with Bu Rina and Pak Andi',
      idempotency_key: 'qual-rina-001',
    };
    expect(validateToolArguments({ mcpTool: recordQualificationAndHandoffTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: recordQualificationAndHandoffTool,
      args,
      responses: [
        envelope({
          id: UUID_3,
          fit_score: 'strong_fit',
          owner_transferred: true,
          handoff_to_user_id: 42,
        }),
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url).toContain('/api/v2/sales-ops/qualifications');
    expect(requests[0]!.headers?.['idempotency-key']).toBe('qual-rina-001');
    expect(requests[0]!.body).not.toHaveProperty('idempotency_key');
    expect(result.structuredContent).toMatchObject({ owner_transferred: true });
  });

  test('log_social_interaction posts LinkedIn/Instagram activity with Idempotency-Key', async () => {
    const args = {
      platform: 'linkedin',
      interaction_kind: 'dm_received',
      direction: 'inbound',
      contact_id: UUID_1,
      external_handle: '@burina-ops',
      content_excerpt: 'Interested in the 1-warehouse approval pilot',
      source: 'linkedin_post',
      campaign_ref: 'q2-distributor-pilot',
      idempotency_key: 'social-li-001',
    };
    expect(validateToolArguments({ mcpTool: logSocialInteractionTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: logSocialInteractionTool,
      args,
      responses: [
        envelope({
          id: UUID_3,
          platform: 'linkedin',
          interaction_kind: 'dm_received',
          direction: 'inbound',
          lifecycle_event_id: UUID_2,
        }),
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url).toContain('/api/v2/sales-ops/social-interactions');
    expect(requests[0]!.headers?.['idempotency-key']).toBe('social-li-001');
    expect(requests[0]!.body).not.toHaveProperty('idempotency_key');
  });

  test('create_sales_sequence validates whatsapp step_type with channel/template metadata', async () => {
    const args = {
      name: 'ID Distributor Outbound',
      time_zone: 'Asia/Jakarta',
      steps: [
        {
          step_type: 'whatsapp',
          whatsapp_channel_id: UUID_1,
          whatsapp_template_id: UUID_2,
          body: 'Halo Bu Rina, boleh kami kirim 1-pager pilot approval gudang?',
          delay_days: 0,
        },
      ],
    };
    expect(validateToolArguments({ mcpTool: createSalesSequenceTool, args })).toBeUndefined();

    const { result, requests } = await sendThroughSDK({
      tool: createSalesSequenceTool,
      args,
      responses: [envelope({ id: UUID_3, name: 'ID Distributor Outbound' })],
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url).toContain('/api/v2/sanka-ai/apps/sales-engagement/sequences');
  });

  test.each([
    {
      name: 'get_discount_guardrail',
      tool: getDiscountGuardrailTool,
      args: {},
      method: 'GET',
      path: '/api/v2/sales-ops/discount-guardrails',
      res: { max_auto_discount_percent: 15, block_send_until_approved: true },
    },
    {
      name: 'update_discount_guardrail',
      tool: updateDiscountGuardrailTool,
      args: { max_auto_discount_percent: 10, min_margin_percent: 40, block_send_until_approved: true },
      method: 'PUT',
      path: '/api/v2/sales-ops/discount-guardrails',
      res: { max_auto_discount_percent: 10, min_margin_percent: 40, block_send_until_approved: true },
    },
    {
      name: 'approve_offer_discount',
      tool: approveOfferDiscountTool,
      args: { offer_id: UUID_1, note: 'Approved by Sales Manager for pilot' },
      method: 'POST',
      path: `/api/v2/sales-ops/offers/${UUID_1}/approve-discount`,
      res: { id: UUID_1, buyer_status: 'sent' },
    },
    {
      name: 'list_qualifications',
      tool: listQualificationsTool,
      args: { deal_id: UUID_1, fit_score: 'strong_fit' },
      method: 'GET',
      path: '/api/v2/sales-ops/qualifications',
      res: { items: [], total: 0 },
    },
    {
      name: 'get_deal_buying_gates',
      tool: getDealBuyingGatesTool,
      args: { deal_id: UUID_1 },
      method: 'GET',
      path: `/api/v2/sales-ops/deals/${UUID_1}/buying-gates`,
      res: { deal_id: UUID_1, gates: [], total: 0, approved_count: 0, blocked_count: 0, all_cleared: false },
    },
    {
      name: 'update_deal_buying_gates',
      tool: updateDealBuyingGatesTool,
      args: {
        deal_id: UUID_1,
        gates: [
          {
            gate_key: 'finance',
            label: 'Finance Rule Review',
            status: 'in_review',
            stakeholder_name: 'Pak Andi',
          },
          { gate_key: 'it_security', label: 'IT Security Check', status: 'approved' },
        ],
      },
      method: 'PUT',
      path: `/api/v2/sales-ops/deals/${UUID_1}/buying-gates`,
      res: { deal_id: UUID_1, gates: [], total: 2, approved_count: 1, blocked_count: 0, all_cleared: false },
    },
    {
      name: 'list_social_interactions',
      tool: listSocialInteractionsTool,
      args: { platform: 'instagram', limit: 20 },
      method: 'GET',
      path: '/api/v2/sales-ops/social-interactions',
      res: { items: [], total: 0 },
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
