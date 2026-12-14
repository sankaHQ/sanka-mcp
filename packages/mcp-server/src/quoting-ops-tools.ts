import { McpTool, asErrorResult } from './types';

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const round1 = (value: number): number => Math.round((value + Number.EPSILON) * 10) / 10;

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const asString = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value.trim() : fallback;

const sellFromCogs = (cogs: number, marginPct: number): number => {
  const denom = Math.max(0.15, 1 - marginPct / 100);
  return round2(cogs / denom);
};

export interface PricebookItemDiff {
  sku: string;
  name: string;
  category: 'garment_blank' | 'decoration_service' | 'addon';
  currency: string;
  unit_cost: number;
  unit_price: number;
  base_margin_pct: number;
  sanka_endpoint: string;
}

export const auditPricebookSyncTool: McpTool = {
  metadata: {
    resource: 'items',
    operation: 'read',
    tags: ['crm', 'items', 'pricebook', 'price_table', 'import', 'margin', 'onboarding'],
    httpMethod: 'post',
    httpPath: '/internal/quoting-ops/audit-pricebook-sync',
    operationId: 'quotingOps.auditPricebookSync',
  },
  tool: {
    name: 'audit_pricebook_sync',
    title: 'Audit pricebook sync (dry-run)',
    description:
      'Deterministically audit a client pricebook (garment blanks, volume tiers, decoration rates, addons/freight) before committing anything to Sanka Items or Company Price Tables. Checks for invalid COGS, MOQ, duplicate SKUs, negative margins, and margin-floor violations, and returns the exact Sanka Item upsert diff for owner approval.',
    inputSchema: {
      type: 'object',
      properties: {
        company_tag: {
          type: 'string',
          description: 'Tenant company tag, e.g. tenant:apex-workwear-au.',
        },
        currency: {
          type: 'string',
          description: 'ISO currency code, e.g. AUD or GBP.',
        },
        margin_floor_pct: {
          type: 'number',
          description: 'Minimum acceptable gross margin percentage (default 35).',
          default: 35,
        },
        garment_blanks: {
          type: 'array',
          description: 'Garment blank SKUs from the client spreadsheet.',
          items: {
            type: 'object',
            properties: {
              sku: { type: 'string' },
              name: { type: 'string' },
              moq: { type: 'number' },
              unit_cost: { type: 'number' },
              ext_size_surcharge: { type: 'number' },
            },
            required: ['sku', 'name', 'unit_cost'],
          },
        },
        volume_tiers: {
          type: 'array',
          description: 'MOQ volume tiers with target gross margin percentage.',
          items: {
            type: 'object',
            properties: {
              tier_code: { type: 'string' },
              min_qty: { type: 'number' },
              max_qty: { type: 'number' },
              target_margin_pct: { type: 'number' },
              deco_discount_pct: { type: 'number' },
            },
            required: ['min_qty', 'target_margin_pct'],
          },
        },
        decoration_rates: {
          type: 'array',
          description: 'Decoration methods (embroidery, screen_print, dtf) and COGS.',
          items: {
            type: 'object',
            properties: {
              method: { type: 'string' },
              variant_key: { type: 'string' },
              label: { type: 'string' },
              unit_cost: { type: 'number' },
            },
            required: ['method', 'variant_key', 'label', 'unit_cost'],
          },
        },
        addons_and_freight: {
          type: 'array',
          description: 'Add-ons, rush fees, and freight rules.',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              label: { type: 'string' },
              unit_cost: { type: 'number' },
              unit_price: { type: 'number' },
            },
            required: ['code', 'label', 'unit_cost', 'unit_price'],
          },
        },
      },
      required: ['company_tag', 'currency', 'garment_blanks'],
    },
    annotations: {
      title: 'Audit pricebook sync (dry-run)',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ args }) => {
    const companyTag = asString(args?.['company_tag']);
    const currency = asString(args?.['currency']).toUpperCase();
    if (!companyTag || !currency) {
      return asErrorResult('`company_tag` and `currency` are required.');
    }

    const marginFloorPct = asNumber(args?.['margin_floor_pct'], 35);
    const blanks = Array.isArray(args?.['garment_blanks']) ? args['garment_blanks'] : [];
    const tiers = Array.isArray(args?.['volume_tiers']) ? args['volume_tiers'] : [];
    const decos = Array.isArray(args?.['decoration_rates']) ? args['decoration_rates'] : [];
    const addons = Array.isArray(args?.['addons_and_freight']) ? args['addons_and_freight'] : [];

    const anomalies: string[] = [];
    const diffs: PricebookItemDiff[] = [];
    const seenSkus = new Set<string>();

    const sortedTiers = [...tiers].sort(
      (a, b) =>
        asNumber((a as Record<string, unknown>)['min_qty']) -
        asNumber((b as Record<string, unknown>)['min_qty']),
    );
    const baseTierMarginPct =
      sortedTiers.length > 0 ?
        asNumber((sortedTiers[0] as Record<string, unknown>)['target_margin_pct'], 45)
      : 45;

    if (tiers.length === 0) {
      anomalies.push('No volume_tiers configured in pricebook.');
    }
    if (blanks.length === 0) {
      anomalies.push('No garment_blanks provided in pricebook.');
    }

    for (const raw of blanks) {
      const row = (raw ?? {}) as Record<string, unknown>;
      const sku = asString(row['sku']);
      const name = asString(row['name']);
      const moq = asNumber(row['moq'], 1);
      const unitCost = asNumber(row['unit_cost'], -1);

      if (!sku) {
        anomalies.push('Garment blank row is missing sku.');
        continue;
      }
      if (seenSkus.has(sku)) {
        anomalies.push(`Duplicate SKU detected: ${sku}.`);
      }
      seenSkus.add(sku);
      if (unitCost <= 0) {
        anomalies.push(`SKU ${sku} has invalid unit_cost (${unitCost} ${currency}).`);
      }
      if (moq < 1) {
        anomalies.push(`SKU ${sku} has invalid MOQ (${moq}).`);
      }

      const unitPrice = unitCost > 0 ? sellFromCogs(unitCost, baseTierMarginPct) : 0;
      const marginPct = unitPrice > 0 ? round1(((unitPrice - unitCost) / unitPrice) * 100) : 0;
      if (unitPrice > 0 && marginPct < marginFloorPct) {
        anomalies.push(
          `SKU ${sku} baseline margin (${marginPct}%) is below margin floor (${marginFloorPct}%).`,
        );
      }

      diffs.push({
        sku,
        name: name || sku,
        category: 'garment_blank',
        currency,
        unit_cost: round2(Math.max(0, unitCost)),
        unit_price: unitPrice,
        base_margin_pct: marginPct,
        sanka_endpoint: '/v2/public/items',
      });
    }

    for (const raw of decos) {
      const row = (raw ?? {}) as Record<string, unknown>;
      const method = asString(row['method']);
      const variant = asString(row['variant_key']);
      const label = asString(row['label']);
      const unitCost = asNumber(row['unit_cost'], -1);
      const sku = `DECO-${method.toUpperCase()}-${variant.toUpperCase()}`;

      if (unitCost < 0) {
        anomalies.push(`Decoration ${sku} has negative unit_cost (${unitCost}).`);
      }
      const unitPrice = unitCost > 0 ? sellFromCogs(unitCost, baseTierMarginPct) : 0;
      const marginPct = unitPrice > 0 ? round1(((unitPrice - unitCost) / unitPrice) * 100) : 0;
      if (unitPrice < unitCost) {
        anomalies.push(`Decoration ${sku} has sell < COGS.`);
      }

      diffs.push({
        sku,
        name: label || sku,
        category: 'decoration_service',
        currency,
        unit_cost: round2(Math.max(0, unitCost)),
        unit_price: unitPrice,
        base_margin_pct: marginPct,
        sanka_endpoint: '/v2/public/items',
      });
    }

    for (const raw of addons) {
      const row = (raw ?? {}) as Record<string, unknown>;
      const code = asString(row['code']);
      const label = asString(row['label']);
      const unitCost = asNumber(row['unit_cost'], 0);
      const unitPrice = asNumber(row['unit_price'], 0);
      const sku = `ADDON-${code.toUpperCase()}`;
      const marginPct = unitPrice > 0 ? round1(((unitPrice - unitCost) / unitPrice) * 100) : 0;

      if (unitPrice < unitCost) {
        anomalies.push(`Addon ${sku} has unit_price (${unitPrice}) < unit_cost (${unitCost}).`);
      }

      diffs.push({
        sku,
        name: label || sku,
        category: 'addon',
        currency,
        unit_cost: round2(unitCost),
        unit_price: round2(unitPrice),
        base_margin_pct: marginPct,
        sanka_endpoint: '/v2/public/items',
      });
    }

    const result = {
      valid: anomalies.length === 0,
      dry_run: true,
      company_tag: companyTag,
      currency,
      margin_floor_pct: marginFloorPct,
      base_tier_margin_pct: baseTierMarginPct,
      counts: {
        garment_blanks: blanks.length,
        volume_tiers: tiers.length,
        decoration_rates: decos.length,
        addons_and_freight: addons.length,
        sanka_items_planned: diffs.length,
      },
      anomalies,
      sanka_item_diffs: diffs,
    };

    const summary =
      result.valid ?
        `Pricebook dry-run PASSED for ${companyTag} (${diffs.length} Sanka Items ready for owner-approved upsert; base tier margin ${baseTierMarginPct}%).`
      : `Pricebook dry-run BLOCKED for ${companyTag}: ${anomalies.length} anomaly(ies) found. Fix before committing to Sanka.`;

    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: result,
    };
  },
};

export const evaluateQuoteMarginGuardrailTool: McpTool = {
  metadata: {
    resource: 'estimates',
    operation: 'read',
    tags: ['crm', 'estimates', 'quote', 'margin', 'approval', 'guardrail', 'rfq'],
    httpMethod: 'post',
    httpPath: '/internal/quoting-ops/evaluate-margin-guardrail',
    operationId: 'quotingOps.evaluateQuoteMarginGuardrail',
  },
  tool: {
    name: 'evaluate_quote_margin_guardrail',
    title: 'Evaluate quote margin & guardrail',
    description:
      'Deterministically calculate quote totals, tax (AU 10% GST / UK 20% VAT), deposit amount, COGS, and gross margin % with zero LLM math. Blocks release if mandatory RFQ specs are missing or if gross margin falls below margin_floor_pct (default 35%) without an explicit owner override_reason. Returns a ready-to-use create_estimate payload.',
    inputSchema: {
      type: 'object',
      properties: {
        company_tag: {
          type: 'string',
          description: 'Tenant company tag, e.g. tenant:apex-workwear-au.',
        },
        currency: {
          type: 'string',
          description: 'ISO currency code, e.g. AUD or GBP.',
        },
        tax_rate: {
          type: 'number',
          description: 'Decimal tax rate (0.10 for AU GST, 0.20 for UK VAT).',
          default: 0.1,
        },
        tax_label: {
          type: 'string',
          description: 'Tax label (GST, VAT, TAX).',
          default: 'GST',
        },
        deposit_pct: {
          type: 'number',
          description: 'Deposit percentage (default 50).',
          default: 50,
        },
        margin_floor_pct: {
          type: 'number',
          description: 'Minimum allowed gross margin percentage (default 35).',
          default: 35,
        },
        high_value_threshold: {
          type: 'number',
          description: 'Grand total threshold that flags high_value_followup (default 2500).',
          default: 2500,
        },
        missing_required_specs: {
          type: 'array',
          description:
            'List of missing mandatory RFQ specs (e.g. ["garment_sku", "quantity", "decoration_method"]). Non-empty list blocks pricing.',
          items: { type: 'string' },
        },
        override_reason: {
          type: 'string',
          description:
            'Explicit owner margin override reason (min 5 chars) required to release when gross_margin_pct < margin_floor_pct.',
        },
        line_items: {
          type: 'array',
          description: 'Sell line items (ex-tax).',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              sku: { type: 'string' },
              quantity: { type: 'number' },
              unit_price: { type: 'number' },
            },
            required: ['name', 'quantity', 'unit_price'],
          },
        },
        cost_line_items: {
          type: 'array',
          description: 'COGS line items.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              sku: { type: 'string' },
              quantity: { type: 'number' },
              unit_cost: { type: 'number' },
            },
            required: ['name', 'quantity', 'unit_cost'],
          },
        },
      },
      required: ['company_tag', 'currency'],
    },
    annotations: {
      title: 'Evaluate quote margin & guardrail',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ args }) => {
    const companyTag = asString(args?.['company_tag']);
    const currency = asString(args?.['currency']).toUpperCase();
    if (!companyTag || !currency) {
      return asErrorResult('`company_tag` and `currency` are required.');
    }

    const taxRate = asNumber(args?.['tax_rate'], 0.1);
    const taxLabel = asString(args?.['tax_label'], 'GST');
    const depositPct = asNumber(args?.['deposit_pct'], 50);
    const marginFloorPct = asNumber(args?.['margin_floor_pct'], 35);
    const highValueThreshold = asNumber(args?.['high_value_threshold'], 2500);
    const overrideReason = asString(args?.['override_reason']);
    const missingSpecs =
      Array.isArray(args?.['missing_required_specs']) ?
        args['missing_required_specs'].map((v) => asString(v)).filter(Boolean)
      : [];

    if (missingSpecs.length > 0) {
      const blocked = {
        release_allowed: false,
        quote_status: 'pending_clarification',
        zero_llm_math_verified: true,
        missing_specs_blocked: true,
        blocking_missing_fields: missingSpecs,
        margin_floor_passed: false,
        requires_margin_override: false,
        high_value_followup: false,
        company_tag: companyTag,
        currency,
      };
      return {
        content: [
          {
            type: 'text',
            text: `Pricing BLOCKED: ${missingSpecs.length} mandatory RFQ spec(s) missing (${missingSpecs.join(
              ', ',
            )}). Draft a clarification reply instead of fabricating prices.`,
          },
        ],
        structuredContent: blocked,
      };
    }

    const rawSellLines = Array.isArray(args?.['line_items']) ? args['line_items'] : [];
    const rawCostLines = Array.isArray(args?.['cost_line_items']) ? args['cost_line_items'] : [];
    if (rawSellLines.length === 0) {
      return asErrorResult('`line_items` must contain at least one sell line item when specs are complete.');
    }

    const normalizedSellLines = rawSellLines.map((raw) => {
      const item = (raw ?? {}) as Record<string, unknown>;
      const qty = asNumber(item['quantity'], 0);
      const unitPrice = asNumber(item['unit_price'], 0);
      const lineTotal = round2(qty * unitPrice);
      return {
        name: asString(item['name'], 'Line Item'),
        ...(asString(item['sku']) ? { sku: asString(item['sku']) } : {}),
        quantity: qty,
        unit_price: round2(unitPrice),
        total_price_without_tax: lineTotal,
        total_price: round2(lineTotal * (1 + taxRate)),
      };
    });

    const normalizedCostLines = rawCostLines.map((raw) => {
      const item = (raw ?? {}) as Record<string, unknown>;
      const qty = asNumber(item['quantity'], 0);
      const unitCost = asNumber(item['unit_cost'], 0);
      return {
        name: asString(item['name'], 'COGS Line'),
        ...(asString(item['sku']) ? { sku: asString(item['sku']) } : {}),
        quantity: qty,
        unit_cost: round2(unitCost),
        amount: round2(qty * unitCost),
      };
    });

    const subtotalExTax = round2(
      normalizedSellLines.reduce((sum, line) => sum + line.total_price_without_tax, 0),
    );
    const taxAmount = round2(subtotalExTax * taxRate);
    const grandTotal = round2(subtotalExTax + taxAmount);
    const depositAmount = round2(grandTotal * (depositPct / 100));
    const totalCogs = round2(normalizedCostLines.reduce((sum, line) => sum + line.amount, 0));
    const grossProfit = round2(subtotalExTax - totalCogs);
    const grossMarginPct = subtotalExTax > 0 ? round1((grossProfit / subtotalExTax) * 100) : 0;

    const marginFloorPassed = grossMarginPct >= marginFloorPct;
    const requiresMarginOverride = !marginFloorPassed;
    const overrideAccepted = requiresMarginOverride && overrideReason.length >= 5;
    const releaseAllowed = marginFloorPassed || overrideAccepted;
    const highValueFollowup = grandTotal >= highValueThreshold;

    const result = {
      release_allowed: releaseAllowed,
      quote_status: 'open',
      zero_llm_math_verified: true,
      missing_specs_blocked: false,
      blocking_missing_fields: [],
      margin_floor_pct: marginFloorPct,
      gross_margin_pct: grossMarginPct,
      margin_floor_passed: marginFloorPassed,
      requires_margin_override: requiresMarginOverride,
      override_accepted: overrideAccepted,
      override_reason: overrideReason || null,
      high_value_threshold: highValueThreshold,
      high_value_followup: highValueFollowup,
      totals: {
        currency,
        subtotal_ex_tax: subtotalExTax,
        tax_label: taxLabel,
        tax_rate: taxRate,
        tax_amount: taxAmount,
        grand_total: grandTotal,
        deposit_pct: depositPct,
        deposit_amount: depositAmount,
        total_cogs: totalCogs,
        gross_profit: grossProfit,
      },
      create_estimate_preview: {
        currency,
        tax_rate: round2(taxRate * 100),
        total_price_without_tax: subtotalExTax,
        total_price: grandTotal,
        line_items: normalizedSellLines,
        cost_line_items: normalizedCostLines,
        custom_fields: {
          company_tag: companyTag,
          total_cogs: totalCogs,
          gross_margin_pct: grossMarginPct,
          high_value_followup: highValueFollowup,
          quote_status: 'open',
        },
      },
    };

    const summary =
      releaseAllowed ?
        `Quote guardrail PASSED (${currency} ${grandTotal.toFixed(
          2,
        )} incl. ${taxLabel}; COGS ${totalCogs.toFixed(2)}; Gross Margin ${grossMarginPct}%${
          overrideAccepted ? ` — owner override: ${overrideReason}` : ''
        }).${highValueFollowup ? ' Flagged high_value_followup (48h SLA).' : ''}`
      : `Quote guardrail BLOCKED: Gross Margin ${grossMarginPct}% is below floor ${marginFloorPct}%. Provide an explicit owner override_reason (>= 5 chars) before creating/sending the Estimate.`;

    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: result,
    };
  },
};

export const quotingOpsTools: McpTool[] = [auditPricebookSyncTool, evaluateQuoteMarginGuardrailTool];
