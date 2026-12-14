import { configureLogger } from '../../packages/mcp-server/src/logger';
import {
  crmCreateWorkspaceMessageDraftTool,
  crmGetStripeBillingStatusTool,
  crmSendInvoiceEmailTool,
} from '../../packages/mcp-server/src/crm-tools';
import { selectTools } from '../../packages/mcp-server/src/server';

const makeAuthReqContext = (client: Record<string, unknown>) =>
  ({
    client,
    auth: {
      authenticated: true,
      authMode: 'oauth_bearer',
    },
  }) as never;

describe('Sanka Bot billing & retention MCP tools', () => {
  beforeAll(() => {
    configureLogger({ level: 'error', pretty: false });
  });

  it('registers create_workspace_message_draft and get_stripe_billing_status in the full profile', () => {
    const toolNames = selectTools(undefined, 'full').map((tool) => tool.tool.name);
    expect(toolNames).toContain('create_workspace_message_draft');
    expect(toolNames).toContain('get_stripe_billing_status');
    expect(toolNames).toContain('send_invoice_email');
  });

  it('send_invoice_email forces action=draft and creates approval request when require_approval=true', async () => {
    const post = jest.fn(async (path: string, _options?: { body?: Record<string, unknown> }) => {
      if (path === '/api/v2/public/invoices/inv-123/email') {
        return {
          ok: true,
          status: 'draft',
          invoice_id: 'inv-123',
          message_id: 'msg-draft-1',
          thread_id: 'thr-1',
        };
      }
      if (path === '/api/v2/public/approval-requests') {
        return {
          ok: true,
          id: 'appr-1',
          status: 'pending',
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await crmSendInvoiceEmailTool.handler({
      reqContext: makeAuthReqContext({ post }),
      args: {
        invoice_id: 'inv-123',
        action: 'send',
        send_draft_message_id: 'should-be-stripped',
        to: ['billing@client.com.au'],
        subject: 'Overdue Retainer Reminder',
        body: 'Friendly reminder regarding your monthly retainer.',
        require_approval: true,
        approver_user_ids: ['user-shafwan'],
        approval_comment: 'Please approve H+7 overdue reminder.',
      },
    });

    expect(post).toHaveBeenNthCalledWith(1, '/api/v2/public/invoices/inv-123/email', {
      body: expect.objectContaining({
        action: 'draft',
        to: ['billing@client.com.au'],
        subject: 'Overdue Retainer Reminder',
      }),
      query: { language: 'ja' },
    });
    const firstCallBody = post.mock.calls[0]?.[1]?.body;
    expect(firstCallBody?.['send_draft_message_id']).toBeUndefined();

    expect(post).toHaveBeenNthCalledWith(2, '/api/v2/public/approval-requests', {
      body: {
        object: 'invoice',
        record_id: 'inv-123',
        approver_user_ids: ['user-shafwan'],
        comment: 'Please approve H+7 overdue reminder.',
      },
    });

    expect(result.structuredContent).toEqual(
      expect.objectContaining({
        approval_gated: true,
        approval_status: 'pending_approval',
        draft_message_id: 'msg-draft-1',
        approval_request: { ok: true, id: 'appr-1', status: 'pending' },
      }),
    );
  });

  it('create_workspace_message_draft auto-resolves single channel, hardcodes draft, and links approval', async () => {
    const get = jest.fn(async (path: string) => {
      if (path === '/api/v2/workspace/messages/compose/bootstrap') {
        return {
          ok: true,
          data: {
            channels: [{ id: 'ch-gmail-1', email: 'ops@frametip.com' }],
          },
        };
      }
      throw new Error(`Unexpected GET path: ${path}`);
    });
    const post = jest.fn(async (path: string) => {
      if (path === '/api/v2/workspace/messages/compose/messages') {
        return {
          ok: true,
          data: {
            thread_id: 'thr-ret-1',
            message_id: 'msg-ret-1',
            status: 'draft',
            sent_count: 0,
          },
        };
      }
      if (path === '/api/v2/public/approval-requests') {
        return { ok: true, id: 'appr-ret-1', status: 'pending' };
      }
      throw new Error(`Unexpected POST path: ${path}`);
    });

    const result = await crmCreateWorkspaceMessageDraftTool.handler({
      reqContext: makeAuthReqContext({ get, post }),
      args: {
        to: ['founder@workwear.com.au'],
        subject: 'Monthly Quote Activity Check-in',
        body: 'We noticed your quote volume dipped this month—want to review templates?',
        approval_object: 'company',
        approval_record_id: 'comp-1',
        approver_user_ids: ['user-shafwan'],
      },
    });

    expect(post).toHaveBeenNthCalledWith(1, '/api/v2/workspace/messages/compose/messages', {
      body: expect.objectContaining({
        channel_id: 'ch-gmail-1',
        recipients: ['founder@workwear.com.au'],
        subject: 'Monthly Quote Activity Check-in',
        action: 'draft',
      }),
    });
    expect(post).toHaveBeenNthCalledWith(2, '/api/v2/public/approval-requests', {
      body: expect.objectContaining({
        object: 'company',
        record_id: 'comp-1',
        approver_user_ids: ['user-shafwan'],
      }),
    });
    expect(result.structuredContent).toEqual(
      expect.objectContaining({
        ok: true,
        status: 'draft',
        sent_count: 0,
        channel_id: 'ch-gmail-1',
        message_id: 'msg-ret-1',
        approval_gated: true,
      }),
    );
  });

  it('get_stripe_billing_status reports connected vs sanka_native accurately', async () => {
    const getConnected = jest.fn(async (path: string) => {
      if (path === '/api/v2/integrations/stripe-connect/status') {
        return { ok: true, data: { connected: true, charges_enabled: true } };
      }
      if (path === '/api/v2/integrations/channels') {
        return {
          ok: true,
          data: {
            channels: [
              { id: 'ch-stripe-1', provider: 'stripe', name: 'Stripe AUD' },
              { id: 'ch-gmail-1', provider: 'gmail', name: 'Gmail' },
            ],
          },
        };
      }
      return null;
    });

    const connectedResult = await crmGetStripeBillingStatusTool.handler({
      reqContext: makeAuthReqContext({ get: getConnected }),
      args: {},
    });
    expect(connectedResult.structuredContent).toEqual(
      expect.objectContaining({
        ok: true,
        connected: true,
        recommended_billing_mode: 'stripe_or_sanka_native',
      }),
    );

    const getDisconnected = jest.fn(async () => ({ ok: true, data: { connected: false, channels: [] } }));
    const disconnectedResult = await crmGetStripeBillingStatusTool.handler({
      reqContext: makeAuthReqContext({ get: getDisconnected }),
      args: {},
    });
    expect(disconnectedResult.structuredContent).toEqual(
      expect.objectContaining({
        ok: true,
        connected: false,
        recommended_billing_mode: 'sanka_native',
      }),
    );
  });
});
