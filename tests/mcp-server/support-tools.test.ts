import {
  supportGetMyTicketTool,
  supportListMyTicketsTool,
  supportReadMyAttachmentTool,
} from '../../packages/mcp-server/src/support-tools';
import { validateToolArguments } from '../../packages/mcp-server/src/tool-argument-validator';
import type { McpTool } from '../../packages/mcp-server/src/types';
import { envelope, firstTextContent, sendThroughSDK, type V2Request } from './crm/helpers';

const API = 'http://localhost:5000/api/v2';
const THREAD_ID = '6f1d2c3b-4a59-4e8f-9d7c-1b2a3c4d5e6f';
const ATTACHMENT_ID = 'aa05173c-7a87-4e41-b724-bc61ec765dac';
const IMAGE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';
const attachment = { id: ATTACHMENT_ID, file_name: 'screen.png', content_type: 'image/png', size: 67 };

// A customer's ticket as GET /support/threads returns it: internal status and AI triage included.
const customerThread = {
  id: THREAD_ID,
  title: 'Invoices do not export',
  status: 'feature_pending',
  ticket_state: 'open',
  ticket_closed_at: null,
  channel_label: 'Sanka',
  shared_to_workspace: false,
  needs_human: true,
  ai_confidence: 0.2,
  ai_escalation_reason: 'unsupported_feature',
  assigned_support_user: null,
  can_share: true,
  unread: true,
  last_message_at: '2026-11-12T10:00:00Z',
  updated_at: '2026-11-12T10:00:00Z',
};
const customerMessages = [
  {
    id: 'm1',
    role: 'user',
    author: { id: '7', name: 'Aiko', email: 'aiko@acme.test' },
    content: 'Export fails',
    attachments: [{ ...attachment, download_url: '/internal/download' }],
  },
  { id: 'm2', role: 'ai', author: null, content: 'Which format?' },
  { id: 'm3', role: 'human', author: null, content: 'We are fixing it.', attachments: [] },
];

const apiError = (status: number, code: string, message: string) =>
  new Response(JSON.stringify({ success: false, error: { code, message, details: {} } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// Each row: the tool call, the requests it must send, the API answers and what the tool returns.
const cases: Array<{
  name: string;
  tool: McpTool;
  args: Record<string, unknown>;
  responses: Response[];
  requests: V2Request[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  text?: string[];
  /** Values the result must never carry. */
  absent?: string[];
}> = [
  {
    name: 'a customer lists closed tickets without internal status or AI triage',
    tool: supportListMyTicketsTool,
    args: { state: 'closed' },
    responses: [
      envelope({
        threads: [
          customerThread,
          { ...customerThread, id: 'closed-1', ticket_state: 'closed', status: 'done' },
        ],
      }),
    ],
    requests: [{ method: 'GET', url: `${API}/support/threads` }],
    structuredContent: { tickets: [{ id: 'closed-1', ticket_state: 'closed', opened_by_you: true }] },
    absent: ['"status"', 'done', 'unsupported_feature', 'ai_confidence'],
  },
  {
    name: 'a customer reads a ticket: Sanka Support replied, staff stay anonymous',
    tool: supportGetMyTicketTool,
    args: { ticket_id: THREAD_ID },
    responses: [envelope({ thread: customerThread, messages: customerMessages, ticket_events: [] })],
    requests: [{ method: 'GET', url: `${API}/support/threads/${THREAD_ID}` }],
    structuredContent: {
      ticket: { replied_by_sanka_support: true, last_reply_from: 'Sanka Support', waiting_on: 'customer' },
      messages: [
        {
          from: 'customer',
          author_name: 'Aiko',
          attachments: ['screen.png'],
          attachment_files: [attachment],
        },
        { from: 'Sanka AI' },
        { from: 'Sanka Support', content: 'We are fixing it.' },
      ],
    },
    text: ['Sanka Support has replied.'],
    absent: ['feature_pending', 'author_email', '/internal/download'],
  },
  {
    name: "a customer cannot read someone else's ticket",
    tool: supportGetMyTicketTool,
    args: { ticket_id: THREAD_ID },
    responses: [apiError(403, 'PERMISSION_DENIED', 'Forbidden')],
    requests: [{ method: 'GET', url: `${API}/support/threads/${THREAD_ID}` }],
    isError: true,
    text: ['Only tickets you opened'],
  },
];

describe('Sanka Support tools', () => {
  it('reads an image through the customer attachment route', async () => {
    const { requests, result } = await sendThroughSDK({
      tool: supportReadMyAttachmentTool,
      args: { attachment_id: ATTACHMENT_ID },
      responses: [
        new Response(Buffer.from(IMAGE, 'base64'), {
          headers: { 'Content-Type': 'image/png', 'Content-Disposition': 'inline; filename="screen.png"' },
        }),
      ],
    });
    expect(requests).toEqual([
      { method: 'GET', url: `${API}/support/attachments/${ATTACHMENT_ID}/download` },
    ]);
    expect(result.structuredContent).toMatchObject({ attachment_id: ATTACHMENT_ID, file_name: 'screen.png' });
    expect(result.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: IMAGE });
  });

  it('refuses an attachment outside the customer workspace', async () => {
    const { requests, result } = await sendThroughSDK({
      tool: supportReadMyAttachmentTool,
      args: { attachment_id: ATTACHMENT_ID },
      responses: [apiError(403, 'PERMISSION_DENIED', 'Forbidden')],
    });
    expect(requests).toEqual([
      { method: 'GET', url: `${API}/support/attachments/${ATTACHMENT_ID}/download` },
    ]);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('Only tickets you opened') },
    ]);
  });

  it.each(cases)(
    '$name',
    async ({
      tool,
      args,
      responses,
      requests,
      isError = false,
      structuredContent,
      text = [],
      absent = [],
    }) => {
      expect(validateToolArguments({ mcpTool: tool, args })).toBeUndefined();

      const { requests: sent, result } = await sendThroughSDK({ tool, args, responses });

      expect(sent).toEqual(requests);
      expect(result.isError === true).toBe(isError);
      if (structuredContent) expect(result.structuredContent).toMatchObject(structuredContent);
      for (const fact of text) expect(firstTextContent(result)).toContain(fact);
      const serialized = JSON.stringify(result);
      for (const value of absent) expect(serialized).not.toContain(value);
    },
  );
});
