import {
  crmCreateEstimateTool,
  crmListEstimatePdfTemplatesTool,
  crmSendEstimateEmailTool,
} from '../../packages/mcp-server/src/crm-tools';
import {
  auditPricebookSyncTool,
  evaluateQuoteMarginGuardrailTool,
} from '../../packages/mcp-server/src/quoting-ops-tools';
import type { McpRequestContext } from '../../packages/mcp-server/src/types';

const makeAuthContext = (client: Record<string, unknown>): McpRequestContext =>
  ({
    authenticated: true,
    client,
  }) as unknown as McpRequestContext;

describe('Sanka Bot Quoting Ops & Estimate Tools', () => {
  it('audits a valid pricebook dry-run diff with zero anomalies', async () => {
    const result = await auditPricebookSyncTool.handler({
      reqContext: makeAuthContext({}),
      args: {
        company_tag: 'tenant:apex-workwear-au',
        currency: 'AUD',
        margin_floor_pct: 35,
        garment_blanks: [{ sku: 'HV-POLO-175', name: 'Hi-Vis CoolDry Polo', moq: 20, unit_cost: 11.5 }],
        volume_tiers: [{ tier_code: 'T1', min_qty: 20, max_qty: 49, target_margin_pct: 48 }],
        decoration_rates: [
          { method: 'embroidery', variant_key: 'left_chest', label: 'Left Chest Embroidery', unit_cost: 3.5 },
        ],
        addons_and_freight: [
          { code: 'FREIGHT_METRO', label: 'Metro Freight', unit_cost: 18, unit_price: 25 },
        ],
      },
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured['valid']).toBe(true);
    expect(structured['dry_run']).toBe(true);
    expect(structured['anomalies']).toEqual([]);
    const diffs = structured['sanka_item_diffs'] as Array<Record<string, unknown>>;
    expect(diffs).toHaveLength(3);
    expect(diffs[0]?.['sku']).toBe('HV-POLO-175');
    expect(diffs[1]?.['sku']).toBe('DECO-EMBROIDERY-LEFT_CHEST');
    expect(diffs[2]?.['sku']).toBe('ADDON-FREIGHT_METRO');
  });

  it('blocks pricebook dry-run when COGS <= 0 or margin is below floor', async () => {
    const result = await auditPricebookSyncTool.handler({
      reqContext: makeAuthContext({}),
      args: {
        company_tag: 'tenant:apex-workwear-au',
        currency: 'AUD',
        margin_floor_pct: 35,
        garment_blanks: [{ sku: 'BAD-SKU', name: 'Broken Blank', moq: 0, unit_cost: 0 }],
        volume_tiers: [{ tier_code: 'T1', min_qty: 10, max_qty: 49, target_margin_pct: 25 }],
      },
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured['valid']).toBe(false);
    expect((structured['anomalies'] as string[]).length).toBeGreaterThanOrEqual(2);
  });

  it('blocks pricing when mandatory RFQ specs are missing', async () => {
    const result = await evaluateQuoteMarginGuardrailTool.handler({
      reqContext: makeAuthContext({}),
      args: {
        company_tag: 'tenant:thames-apparel-uk',
        currency: 'GBP',
        tax_rate: 0.2,
        tax_label: 'VAT',
        missing_required_specs: ['quantity', 'decoration_method'],
      },
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured['release_allowed']).toBe(false);
    expect(structured['missing_specs_blocked']).toBe(true);
    expect(structured['quote_status']).toBe('pending_clarification');
  });

  it('computes deterministic totals, flags high-value, and enforces 35% margin floor', async () => {
    const blocked = await evaluateQuoteMarginGuardrailTool.handler({
      reqContext: makeAuthContext({}),
      args: {
        company_tag: 'tenant:apex-workwear-au',
        currency: 'AUD',
        tax_rate: 0.1,
        tax_label: 'GST',
        deposit_pct: 50,
        margin_floor_pct: 35,
        high_value_threshold: 2500,
        line_items: [{ name: 'Hi-Vis Polo', sku: 'HV-POLO-175', quantity: 100, unit_price: 25 }],
        cost_line_items: [{ name: 'HV-POLO-175 COGS', quantity: 100, unit_cost: 18 }],
      },
    });
    const blockedData = blocked.structuredContent as Record<string, unknown>;
    expect(blockedData['release_allowed']).toBe(false);
    expect(blockedData['requires_margin_override']).toBe(true);
    expect(blockedData['gross_margin_pct']).toBe(28);
    expect(blockedData['high_value_followup']).toBe(true);

    const approved = await evaluateQuoteMarginGuardrailTool.handler({
      reqContext: makeAuthContext({}),
      args: {
        company_tag: 'tenant:apex-workwear-au',
        currency: 'AUD',
        tax_rate: 0.1,
        tax_label: 'GST',
        deposit_pct: 50,
        margin_floor_pct: 35,
        high_value_threshold: 2500,
        override_reason: 'Strategic repeat fleet account approved by owner',
        line_items: [{ name: 'Hi-Vis Polo', sku: 'HV-POLO-175', quantity: 100, unit_price: 25 }],
        cost_line_items: [{ name: 'HV-POLO-175 COGS', quantity: 100, unit_cost: 18 }],
      },
    });
    const approvedData = approved.structuredContent as Record<string, unknown>;
    expect(approvedData['release_allowed']).toBe(true);
    expect(approvedData['override_accepted']).toBe(true);
    const preview = approvedData['create_estimate_preview'] as Record<string, unknown>;
    expect(preview['total_price_without_tax']).toBe(2500);
    expect(preview['total_price']).toBe(2750);
    expect(Array.isArray(preview['cost_line_items'])).toBe(true);
  });

  it('forwards cost_line_items in create_estimate and calls estimate PDF template & email endpoints', async () => {
    const createMock = jest.fn().mockResolvedValue({ estimate_id: 'est-1', status: 'created' });
    const getMock = jest
      .fn()
      .mockResolvedValue({ data: { object_type: 'estimate', templates: [{ id: 'tpl-1' }] } });
    const postMock = jest.fn().mockResolvedValue({
      data: { estimate_id: 'est-1', status: 'draft', message: 'Estimate email draft was saved.' },
    });

    const ctx = makeAuthContext({
      public: { estimates: { create: createMock } },
      get: getMock,
      post: postMock,
    });

    await crmCreateEstimateTool.handler({
      reqContext: ctx,
      args: {
        currency: 'AUD',
        line_items: [{ name: 'Hi-Vis Polo', quantity: 50, price: 32 }],
        cost_line_items: [{ name: 'Hi-Vis Polo COGS', quantity: 50, unit_cost: 16 }],
      },
    });
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cost_line_items: [{ name: 'Hi-Vis Polo COGS', quantity: 50, unit_cost: 16 }],
      }),
      undefined,
    );

    await crmListEstimatePdfTemplatesTool.handler({
      reqContext: ctx,
      args: { language: 'en' },
    });
    expect(getMock).toHaveBeenCalledWith('/api/v2/public/estimates/pdf-templates', {
      query: { language: 'en' },
    });

    await crmSendEstimateEmailTool.handler({
      reqContext: ctx,
      args: { estimate_id: 'est-1', template_select: 'tpl-1', language: 'en' },
    });
    expect(postMock).toHaveBeenCalledWith('/api/v2/public/estimates/est-1/email', {
      body: expect.objectContaining({ action: 'draft', template_select: 'tpl-1' }),
      query: { language: 'en' },
    });
  });
});
