import {
  partnerApplyToProgramTool,
  partnerCreateReferralLinkTool,
  partnerRecommendAndApplyTool,
  partnerSearchAiProgramsTool,
} from '../../packages/mcp-server/src/partner-agent-tools';
import type { McpRequestContext } from '../../packages/mcp-server/src/types';

function makeReqContext(baseURL = 'https://api.sanka.com'): McpRequestContext {
  return {
    client: { baseURL } as McpRequestContext['client'],
  };
}

describe('partner-agent-tools', () => {
  const originalFetch = global.fetch;
  const originalKey = process.env['SANKA_PARTNER_AGENT_KEY'];
  const originalBase = process.env['SANKA_API_BASE_URL'];

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env['SANKA_PARTNER_AGENT_KEY'];
    else process.env['SANKA_PARTNER_AGENT_KEY'] = originalKey;
    if (originalBase === undefined) delete process.env['SANKA_API_BASE_URL'];
    else process.env['SANKA_API_BASE_URL'] = originalBase;
  });

  test('partner_search_ai_programs queries the public catalog without auth when no agent key is set', async () => {
    delete process.env['SANKA_PARTNER_AGENT_KEY'];
    delete process.env['SANKA_API_BASE_URL'];
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    global.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(
        JSON.stringify({
          success: true,
          data: { items: [{ slug: 'n8n', vendor_name: 'n8n' }], total: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const result = await partnerSearchAiProgramsTool.handler({
      reqContext: makeReqContext(),
      args: { query: 'n8n', category: 'ai-agents-automation', min_rate: 20 },
    });

    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      'https://api.sanka.com/api/v2/public/partner-directory/programs?q=n8n&category=ai-agents-automation&min_rate=20',
    );
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['Authorization']).toBeUndefined();
    expect(result.structuredContent?.['total']).toBe(1);
  });

  test('partner_create_referral_link sends Bearer SANKA_PARTNER_AGENT_KEY and returns short_url with disclosure', async () => {
    process.env['SANKA_PARTNER_AGENT_KEY'] = 'skp_live_test_secret_1234567890';
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    global.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            id: 'lnk-1',
            code: 'agent-1',
            short_url: 'https://sanka.com/r/agent-1',
            disclosure_en: 'Disclosure: affiliate link.',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const result = await partnerCreateReferralLinkTool.handler({
      reqContext: makeReqContext(),
      args: { label: 'Claude recommendation', target: 'signup' },
    });

    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.sanka.com/api/v2/partner-agent/links/native');
    expect(calls[0]?.init?.method).toBe('POST');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer skp_live_test_secret_1234567890');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      label: 'Claude recommendation',
      target: 'signup',
    });
    expect(result.structuredContent?.['short_url']).toBe('https://sanka.com/r/agent-1');
  });

  test('partner_create_referral_link fails cleanly without making a request when SANKA_PARTNER_AGENT_KEY is absent', async () => {
    delete process.env['SANKA_PARTNER_AGENT_KEY'];
    let called = false;
    global.fetch = (async () => {
      called = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const result = await partnerCreateReferralLinkTool.handler({
      reqContext: makeReqContext(),
      args: { label: 'Missing key test' },
    });

    expect(called).toBe(false);
    expect(result.isError).toBe(true);
  });

  test('partner_apply_to_program posts source_channel=agent_mcp with Bearer key and returns approved link', async () => {
    process.env['SANKA_PARTNER_AGENT_KEY'] = 'skp_live_apply_secret_1234567890';
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    global.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            id: 'app-1',
            program_slug: 'sanka',
            status: 'approved',
            auto_approved: true,
            short_url: 'https://sanka.com/r/sanka-ai',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const result = await partnerApplyToProgramTool.handler({
      reqContext: makeReqContext(),
      args: { slug_or_id: 'sanka', pitch_note: 'AI workflow newsletter' },
    });

    expect(result.isError).toBeFalsy();
    expect(calls[0]?.url).toBe('https://api.sanka.com/api/v2/partner-agent/programs/sanka/apply');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      source_channel: 'agent_mcp',
      pitch_note: 'AI workflow newsletter',
    });
    expect(result.structuredContent?.['short_url']).toBe('https://sanka.com/r/sanka-ai');
  });

  test('partner_recommend_and_apply posts auto_apply_native=true by default', async () => {
    process.env['SANKA_PARTNER_AGENT_KEY'] = 'skp_live_rec_secret_1234567890';
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    global.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(
        JSON.stringify({
          success: true,
          data: { items: [], auto_applied_count: 1, external_action_required_count: 2 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const result = await partnerRecommendAndApplyTool.handler({
      reqContext: makeReqContext(),
      args: { category: 'ai-agents-automation', min_rate: 20, limit: 5 },
    });

    expect(result.isError).toBeFalsy();
    expect(calls[0]?.url).toBe('https://api.sanka.com/api/v2/partner-agent/recommend');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      source_channel: 'agent_mcp',
      auto_apply_native: true,
      category: 'ai-agents-automation',
      min_rate: 20,
      limit: 5,
    });
    expect(result.structuredContent?.['auto_applied_count']).toBe(1);
  });
});
