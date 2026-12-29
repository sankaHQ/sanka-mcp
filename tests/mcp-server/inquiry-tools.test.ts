import { getCapabilityGuidanceTool } from '../../packages/mcp-server/src/capability-guidance-tools';
import {
  addInquiryKnowledgeTool,
  createTicketFromInquiryTool,
  getInquiryTool,
  inquiryTools,
  linkInquiryFeatureRequestTool,
  listFeatureRequestsTool,
  listInquiriesTool,
  listInquiryAgentsTool,
  listInquiryKnowledgeTool,
  listInquiryPipelinesTool,
  readInquiryAttachmentTool,
  replyInquiryTool,
  updateFeatureRequestTool,
  updateInquiryTool,
  updateWorkspaceMessageThreadTool,
} from '../../packages/mcp-server/src/inquiry-tools';
import { validateToolArguments } from '../../packages/mcp-server/src/tool-argument-validator';
import type { McpTool } from '../../packages/mcp-server/src/types';
import { envelope, firstTextContent, sendThroughSDK, type V2Request } from './crm/helpers';

const API = 'http://localhost:5000/api/v2';
const ID = '6f1d2c3b-4a59-4e8f-9d7c-1b2a3c4d5e6f';
const STAGE = '0b6c1a7e-2f3d-4c5b-8a9e-1d2c3b4a5f60';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INQ_42_FILTER = encodeURIComponent(
  JSON.stringify([
    { field: { field_id: 'standard:formatted_inquiry_id' }, operator: 'equals', value: 'INQ-42' },
  ]),
);
const FR = 'fb-1';
const ATTACHMENT = 'aa05173c-7a87-4e41-b724-bc61ec765dac';
const IMAGE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';
const upload = { file_name: 'screen.png', content_base64: IMAGE };
const THREAD = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const ES = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a';
const OTHER_STAGE = '3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b';
// The Messages inbox lists every pipeline's stages; the same name in two pipelines resolves to the default's.
const inboxCatalog = {
  items: [],
  default_pipeline_id: 'p1',
  pipelines: [
    { id: 'p1', name: 'Support', is_default: true },
    { id: 'p2', name: 'Sales', is_default: false },
  ],
  stages: [
    { id: OTHER_STAGE, pipeline_id: 'p2', name: 'Waiting on customer', internal_value: 'waiting' },
    { id: STAGE, pipeline_id: 'p1', name: 'Waiting on customer', internal_value: 'waiting' },
  ],
  external_statuses: [{ id: ES, name: 'Waiting for you', kind: 'waiting_on_requester' }],
};

const detail = {
  id: ID,
  record_id: 'INQ-42',
  number: 42,
  title: 'Refund for order 1001',
  status: 'active',
  stage: { id: STAGE, name: 'In progress', outcome: 'open' },
  external_status: { id: 'es-1', name: 'In progress', kind: 'open' },
  requester: { kind: 'contact', email: 'aiko@acme.test', identity_verified: true },
  account: { external_id: 'acct-9', name: 'Acme' },
  requester_context: { plan: 'pro' },
  assignee: null,
};
const listItem = {
  id: ID,
  record_id: 'INQ-42',
  object_type: 'inquiry',
  status: 'active',
  properties: {
    number: 42,
    record_id: 'INQ-42',
    title: detail.title,
    stage: 'In progress',
    requester_email: 'aiko@acme.test',
  },
};
const timeline = {
  items: [
    { kind: 'message', id: 'm0', role: 'requester', body: 'Hello' },
    { kind: 'message', id: 'm1', role: 'ai', body: 'Let me check.' },
    {
      kind: 'message',
      id: 'm2',
      role: 'requester',
      body: 'Where is my refund?',
      attachments: [
        {
          id: ATTACHMENT,
          file_name: 'screen.png',
          content_type: 'image/png',
          size: 67,
          download_url: `/api/v2/inquiries/${ID}/attachments/${ATTACHMENT}`,
        },
      ],
    },
    {
      kind: 'note',
      id: 'm3',
      role: 'internal_note',
      visibility: 'internal',
      body: 'Check Stripe',
      author: { user_id: 7, name: 'Ken' },
    },
  ],
};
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
}> = [
  {
    name: 'list_inquiries sends every filter to the list route',
    tool: listInquiriesTool,
    args: {
      query: 'refund',
      stage_id: STAGE,
      state: 'open',
      assignee: 'Me',
      account_external_id: 'acct-9',
      priority: 'high',
      include_archived: true,
      limit: 10,
      page: 2,
    },
    responses: [envelope({ items: [listItem], total: 11, page: 2, page_size: 10 })],
    requests: [
      {
        method: 'GET',
        url: `${API}/inquiries?page=2&page_size=10&q=refund&stage_id=${STAGE}&account_external_id=acct-9&assignee_id=me&priority=high&state=open&include_archived=true`,
      },
    ],
    structuredContent: {
      inquiries: [{ id: ID, record_id: 'INQ-42', stage: 'In progress', requester_email: 'aiko@acme.test' }],
      has_more: false,
    },
  },
  {
    name: 'get_inquiry resolves a display id, then reads the record and its timeline with notes marked internal',
    tool: getInquiryTool,
    args: { inquiry_id: 'INQ-42', max_messages: 3 },
    responses: [envelope({ items: [listItem], total: 1 }), envelope(detail), envelope(timeline)],
    requests: [
      { method: 'GET', url: `${API}/inquiries?filters=${INQ_42_FILTER}&include_archived=true&limit=1` },
      { method: 'GET', url: `${API}/inquiries/${ID}` },
      { method: 'GET', url: `${API}/inquiries/${ID}/messages` },
    ],
    structuredContent: {
      inquiry: { requester: { identity_verified: true }, requester_context: { plan: 'pro' } },
      messages: [
        { id: 'm1', from: 'AI', internal: false },
        {
          id: 'm2',
          from: 'requester',
          internal: false,
          attachment_files: [
            { id: ATTACHMENT, file_name: 'screen.png', content_type: 'image/png', size: 67 },
          ],
        },
        { id: 'm3', from: 'internal note', internal: true, author: 'Ken' },
      ],
      omitted_messages: 1,
    },
  },
  {
    name: 'list_inquiries with a display id as the query returns that inquiry, archived or not',
    tool: listInquiriesTool,
    args: { query: 'inq-42' },
    responses: [envelope({ items: [listItem], total: 1 }), envelope(detail)],
    requests: [
      { method: 'GET', url: `${API}/inquiries?filters=${INQ_42_FILTER}&include_archived=true&limit=1` },
      { method: 'GET', url: `${API}/inquiries/${ID}` },
    ],
    structuredContent: {
      inquiries: [{ id: ID, record_id: 'INQ-42', stage: 'In progress', account_external_id: 'acct-9' }],
      total: 1,
    },
    text: ['INQ-42 "Refund for order 1001"', 'aiko@acme.test (Acme, acct-9)'],
  },
  {
    name: 'list_inquiries with an id outside the workspace answers with no inquiry',
    tool: listInquiriesTool,
    args: { query: ID.toUpperCase() },
    responses: [apiError(404, 'INQUIRY_NOT_FOUND', 'Inquiry not found.')],
    requests: [{ method: 'GET', url: `${API}/inquiries/${ID}` }],
    structuredContent: { inquiries: [], total: 0 },
    text: ['No inquiry'],
  },
  {
    name: 'read_inquiry_attachment shows an image from the inquiry attachment route',
    tool: readInquiryAttachmentTool,
    args: { inquiry_id: ID, attachment_id: ATTACHMENT },
    responses: [
      new Response(Buffer.from(IMAGE, 'base64'), {
        headers: { 'Content-Type': 'image/png', 'Content-Disposition': 'inline; filename="screen.png"' },
      }),
    ],
    requests: [{ method: 'GET', url: `${API}/inquiries/${ID}/attachments/${ATTACHMENT}` }],
    structuredContent: { inquiry_id: ID, attachment_id: ATTACHMENT, file_name: 'screen.png' },
  },
  {
    name: 'list_inquiry_agents falls back to the workspace users without the Inquiries settings permission',
    tool: listInquiryAgentsTool,
    args: { query: 'ops' },
    responses: [
      apiError(403, 'PERMISSION_DENIED', 'Forbidden'),
      envelope([{ workspace_user_id: 'wu-1', user_id: 95, name: 'Ops', email: 'ops@sanka.test' }]),
    ],
    requests: [
      { method: 'GET', url: `${API}/inquiries/settings/agents` },
      { method: 'GET', url: `${API}/workspace-users?status=active&page_size=100&q=ops` },
    ],
    structuredContent: {
      source: 'workspace_users',
      agents: [{ user_id: 95, name: 'Ops', email: 'ops@sanka.test' }],
    },
  },
  {
    name: 'update_inquiry assigns by e-mail through the Inquiries agents',
    tool: updateInquiryTool,
    args: { inquiry_id: 'INQ-42', assignee: 'OPS@sanka.test' },
    responses: [
      envelope({ items: [listItem], total: 1 }),
      envelope({
        agents: [
          { user_id: 12, name: 'Ken', email: 'ken@sanka.test', is_active: true },
          { user_id: 95, name: 'Ops', email: 'ops@sanka.test', is_active: true, open_count: 3 },
        ],
      }),
      envelope({ ...detail, assignee: { user_id: 95, name: 'Ops' } }),
    ],
    requests: [
      { method: 'GET', url: `${API}/inquiries?filters=${INQ_42_FILTER}&include_archived=true&limit=1` },
      { method: 'GET', url: `${API}/inquiries/settings/agents` },
      { method: 'PATCH', url: `${API}/inquiries/${ID}`, body: { assignee_user_id: 95 } },
    ],
    text: ['assigned to Ops'],
  },
  {
    name: 'an assignee e-mail nobody in the workspace has changes nothing',
    tool: updateInquiryTool,
    args: { inquiry_id: ID, assignee: 'nobody@else.test' },
    responses: [envelope({ agents: [] })],
    requests: [{ method: 'GET', url: `${API}/inquiries/settings/agents` }],
    isError: true,
    text: ['No user of this workspace has the e-mail nobody@else.test'],
  },
  {
    name: 'a public reply with a file previews the file name and sends nothing',
    tool: replyInquiryTool,
    args: { inquiry_id: ID, attachments: [upload] },
    responses: [envelope(detail)],
    requests: [{ method: 'GET', url: `${API}/inquiries/${ID}` }],
    structuredContent: { status: 'preview', sent: false, attachments: [{ file_name: 'screen.png' }] },
    text: ['Attachments: screen.png.'],
  },
  {
    name: 'an internal note with a file is posted as a form',
    tool: replyInquiryTool,
    args: {
      inquiry_id: ID,
      body: 'Customer screenshot',
      visibility: 'internal',
      attachments: [upload],
      client_message_id: ATTACHMENT,
    },
    responses: [
      envelope({ ...timeline.items[3], attachments: [{ id: ATTACHMENT, file_name: 'screen.png' }] }),
    ],
    requests: [
      {
        method: 'POST',
        url: `${API}/inquiries/${ID}/messages`,
        multipart: {
          body: 'Customer screenshot',
          visibility: 'internal',
          client_message_id: ATTACHMENT,
          files: { filename: 'screen.png', type: 'image/png', base64: IMAGE },
        },
      },
    ],
    structuredContent: { sent: true, item: { internal: true, attachment_files: [{ id: ATTACHMENT }] } },
  },
  {
    name: 'a public reply without confirm previews and sends nothing',
    tool: replyInquiryTool,
    args: { inquiry_id: ID, body: 'Refunded today.' },
    responses: [envelope(detail)],
    requests: [{ method: 'GET', url: `${API}/inquiries/${ID}` }],
    structuredContent: {
      status: 'preview',
      sent: false,
      recipient: 'aiko@acme.test',
      confirmation_token: expect.stringMatching(/^iqr_[0-9a-f]{32}_[0-9a-f]{32}$/),
    },
    text: ['nothing was sent'],
  },
  {
    name: 'confirm without a confirmation_token sends nothing',
    tool: replyInquiryTool,
    args: { inquiry_id: ID, body: 'Refunded today.', confirm: true },
    responses: [],
    requests: [],
    isError: true,
    text: ['needs the confirmation_token'],
  },
  {
    name: 'an internal note needs no confirm and gets a random client_message_id',
    tool: replyInquiryTool,
    args: { inquiry_id: ID, body: 'Check Stripe', visibility: 'internal' },
    responses: [envelope(timeline.items[3])],
    requests: [
      {
        method: 'POST',
        url: `${API}/inquiries/${ID}/messages`,
        body: {
          body: 'Check Stripe',
          visibility: 'internal',
          client_message_id: expect.stringMatching(UUID),
        },
      },
    ],
    structuredContent: { sent: true, item: { internal: true } },
  },
  {
    name: 'update_inquiry sends only the given fields, clearing assignee and priority',
    tool: updateInquiryTool,
    args: {
      inquiry_id: ID,
      stage_id: STAGE,
      external_status_id: 'stage',
      assignee: 'unassigned',
      priority: 'none',
      closed_for_requester: true,
    },
    responses: [envelope(detail)],
    requests: [
      {
        method: 'PATCH',
        url: `${API}/inquiries/${ID}`,
        body: {
          stage_id: STAGE,
          external_status_id: null,
          priority: null,
          closed_for_requester: true,
          assignee_user_id: null,
        },
      },
    ],
    structuredContent: { ok: true, inquiry: { stage: { name: 'In progress' } } },
  },
  {
    name: 'update_inquiry assigns "me" as the connected user',
    tool: updateInquiryTool,
    args: { inquiry_id: ID, assignee: 'me' },
    responses: [
      envelope({ user: { id: 95 } }),
      envelope({ ...detail, assignee: { user_id: 95, name: 'Ops' } }),
    ],
    requests: [
      { method: 'GET', url: `${API}/auth/session` },
      { method: 'PATCH', url: `${API}/inquiries/${ID}`, body: { assignee_user_id: 95 } },
    ],
    text: ['assigned to Ops'],
  },
  {
    name: 'list_inquiry_pipelines returns stages with the status the requester sees',
    tool: listInquiryPipelinesTool,
    args: {},
    responses: [
      envelope({
        pipelines: [
          {
            id: 'p1',
            name: 'Support',
            is_default: true,
            stages: [{ ...detail.stage, internal_value: 'doing', external_status: detail.external_status }],
          },
        ],
        external_statuses: [detail.external_status],
      }),
    ],
    requests: [{ method: 'GET', url: `${API}/inquiries/pipelines` }],
    structuredContent: { pipelines: [{ stages: [{ id: STAGE, external_status: 'In progress' }] }] },
  },
  {
    name: 'create_ticket_from_inquiry posts the ticket stage_key',
    tool: createTicketFromInquiryTool,
    args: { inquiry_id: ID, stage_key: 'todo', include_notes: true },
    responses: [envelope({ ticket_id: 't-1', association_id: 'a-1' })],
    requests: [
      {
        method: 'POST',
        url: `${API}/inquiries/${ID}/tickets`,
        body: { include_notes: true, stage_key: 'todo' },
      },
    ],
    structuredContent: { ticket_id: 't-1', association_id: 'a-1' },
  },
  {
    name: 'link_inquiry_feature_request unlinks with DELETE',
    tool: linkInquiryFeatureRequestTool,
    args: { inquiry_id: ID, feature_request_id: FR, action: 'unlink' },
    responses: [envelope({ items: [] })],
    requests: [{ method: 'DELETE', url: `${API}/inquiries/${ID}/feature-requests/${FR}` }],
    structuredContent: { action: 'unlink', linked_feature_requests: [] },
  },
  {
    name: 'list_feature_requests reads the host feature requests',
    tool: listFeatureRequestsTool,
    args: {},
    responses: [
      envelope({ items: [{ id: FR, title: 'CSV export', status: 'new', linked_inquiry_count: 3 }] }),
    ],
    requests: [{ method: 'GET', url: `${API}/inquiries/feature-requests` }],
    structuredContent: { feature_requests: [{ id: FR, linked_inquiries: 3 }] },
  },
  {
    name: 'update_feature_request patches the status',
    tool: updateFeatureRequestTool,
    args: { feature_request_id: FR, status: 'roadmap' },
    responses: [envelope({ id: FR, title: 'CSV export', status: 'roadmap' })],
    requests: [
      { method: 'PATCH', url: `${API}/inquiries/feature-requests/${FR}`, body: { status: 'roadmap' } },
    ],
  },
  {
    name: 'list_inquiry_knowledge reads the customer knowledge page',
    tool: listInquiryKnowledgeTool,
    args: {},
    responses: [envelope({ items: [], total: 0 })],
    requests: [{ method: 'GET', url: `${API}/inquiries/settings/knowledge?limit=50&offset=0` }],
  },
  {
    name: 'add_inquiry_knowledge reads a site under a path',
    tool: addInquiryKnowledgeTool,
    args: { site_url: 'https://help.acme.test', path_prefix: '/docs' },
    responses: [envelope({ items: [{ id: 'k1', title: 'Docs', status: 'pending' }], queued: 1 })],
    requests: [
      {
        method: 'POST',
        url: `${API}/inquiries/settings/knowledge`,
        body: { site_url: 'https://help.acme.test', path_prefix: '/docs' },
      },
    ],
    structuredContent: { queued: 1 },
  },
  {
    name: 'add_inquiry_knowledge uploads a document through the file route',
    tool: addInquiryKnowledgeTool,
    args: { file: { file_name: 'faq.md', content_base64: 'IyBGQVE=' }, title: 'FAQ' },
    responses: [envelope({ items: [{ id: 'k2', title: 'FAQ', status: 'ready' }], queued: 0 })],
    requests: [
      {
        method: 'POST',
        url: `${API}/inquiries/settings/knowledge/file`,
        multipart: { file: { filename: 'faq.md', type: 'text/markdown', base64: 'IyBGQVE=' }, title: 'FAQ' },
      },
    ],
  },
  {
    name: 'update_workspace_message_thread resolves names through the Messages inbox, then moves the thread',
    tool: updateWorkspaceMessageThreadTool,
    args: {
      thread_id: THREAD,
      stage: 'waiting on customer',
      external_status: 'Waiting for you',
      assignee: 'unassigned',
    },
    responses: [
      envelope(inboxCatalog),
      envelope({
        kind: 'message',
        id: THREAD,
        title: 'Invoice question',
        status: { value: 'waiting', stage_id: STAGE, name: 'Waiting on customer' },
        external_status: { id: ES, name: 'Waiting for you', kind: 'waiting_on_requester' },
        closed: false,
        assignee: null,
      }),
    ],
    requests: [
      { method: 'GET', url: `${API}/workspace/messages/inbox?kind=message&page_size=1` },
      {
        method: 'PATCH',
        url: `${API}/workspace/messages/inbox/items/message/${THREAD}`,
        body: { stage_id: STAGE, external_status_id: ES, assignee_id: null },
      },
    ],
    structuredContent: { ok: true, thread: { status: { stage_id: STAGE } } },
    text: ['status Waiting on customer, customer sees Waiting for you, unassigned'],
  },
  {
    name: 'update_workspace_message_thread lists the stages and external statuses for an unknown name and changes nothing',
    tool: updateWorkspaceMessageThreadTool,
    args: { thread_id: THREAD, stage: 'Escalated' },
    responses: [envelope(inboxCatalog)],
    requests: [{ method: 'GET', url: `${API}/workspace/messages/inbox?kind=message&page_size=1` }],
    isError: true,
    text: [
      'no stage matches "Escalated"',
      `Waiting on customer (waiting, Support) ${STAGE}`,
      'Waiting for you',
    ],
  },
  {
    name: 'a workspace without Inquiries gets a clear error',
    tool: listInquiriesTool,
    args: {},
    responses: [apiError(404, 'INQUIRIES_NOT_ENABLED', 'Inquiries are not enabled for this workspace.')],
    requests: [{ method: 'GET', url: `${API}/inquiries?page=1&page_size=25` }],
    isError: true,
    structuredContent: { code: 'INQUIRIES_NOT_ENABLED' },
    text: ['This workspace has not enabled Inquiries'],
  },
  {
    name: 'get_capability_guidance sends Sanka staff working the support board to the inquiry tools',
    tool: getCapabilityGuidanceTool,
    args: { intent: 'Show my open tickets on the support board' },
    responses: [],
    requests: [],
    structuredContent: { guidance: { intent_family: 'flow_inquiries' } },
  },
  {
    name: 'get_capability_guidance sends a customer inquiry about a login to the inquiry tools, not Sanka Bot',
    tool: getCapabilityGuidanceTool,
    args: { intent: 'Reply to the customer inquiry about a login error' },
    responses: [],
    requests: [],
    structuredContent: {
      guidance: {
        intent_family: 'flow_inquiries',
        recommended_tools: inquiryTools.map(({ tool }) => tool.name),
      },
    },
  },
  ...[
    ['Reply to the customer inquiry in our shared inbox', 'workspace_integration_inbox_messages'],
    ['Migrate our Zendesk inquiries', 'data_migration'],
    // Read actions cover HubSpot deals, contacts and companies, not inquiries, so this stays general.
    ['How many HubSpot inquiries this month', 'general_sanka_capability'],
  ].map(([intent, family]) => ({
    name: `get_capability_guidance keeps "${intent}" away from Inquiries`,
    tool: getCapabilityGuidanceTool,
    args: { intent },
    responses: [] as Response[],
    requests: [] as V2Request[],
    structuredContent: { guidance: { intent_family: family } },
  })),
];

describe('Inquiries tools', () => {
  it('publishes the Inquiries tool names', () => {
    expect(inquiryTools.map(({ tool }) => tool.name)).toEqual([
      'list_inquiries',
      'get_inquiry',
      'read_inquiry_attachment',
      'list_inquiry_agents',
      'reply_inquiry',
      'update_inquiry',
      'list_inquiry_pipelines',
      'create_ticket_from_inquiry',
      'link_inquiry_feature_request',
      'list_feature_requests',
      'update_feature_request',
      'list_inquiry_knowledge',
      'add_inquiry_knowledge',
    ]);
  });

  it("sends a confirmed public reply with the preview's id, reports a replay as duplicate and refuses other text", async () => {
    const reply = (args: Record<string, unknown>, responses: Response[]) =>
      sendThroughSDK({ tool: replyInquiryTool, args: { inquiry_id: ID, ...args }, responses });
    const preview = await reply({ body: 'Refunded today.' }, [envelope(detail)]);
    const token = (preview.result.structuredContent as { confirmation_token: string }).confirmation_token;
    const messageId = token.slice(4, 36).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    const confirmed = { body: 'Refunded today.', confirm: true, confirmation_token: token };
    const sentItem = { kind: 'message', id: 'm9', role: 'agent', body: 'Refunded today.' };

    const first = await reply(confirmed, [envelope(sentItem)]);
    const retry = await reply(confirmed, [envelope({ ...sentItem, duplicate: true })]);
    const otherText = await reply({ ...confirmed, body: 'Refunded tomorrow.' }, []);

    const post = {
      method: 'POST',
      url: `${API}/inquiries/${ID}/messages`,
      body: { body: 'Refunded today.', visibility: 'public', client_message_id: messageId },
    };
    expect(first.requests).toEqual([post]);
    expect(first.result.structuredContent).toMatchObject({
      sent: true,
      duplicate: false,
      client_message_id: messageId,
      item: { from: 'agent', internal: false },
    });
    expect(retry.requests).toEqual([post]);
    expect(retry.result.structuredContent).toMatchObject({ duplicate: true });
    expect(firstTextContent(retry.result)).toContain('nothing was sent again');
    expect(otherText.requests).toEqual([]);
    expect(otherText.result.isError).toBe(true);
  });

  it.each(cases)(
    '$name',
    async ({ tool, args, responses, requests, isError = false, structuredContent, text = [] }) => {
      expect(validateToolArguments({ mcpTool: tool, args })).toBeUndefined();

      const { requests: sent, result } = await sendThroughSDK({ tool, args, responses });

      expect(sent).toEqual(requests);
      expect(result.isError === true).toBe(isError);
      if (structuredContent) expect(result.structuredContent).toMatchObject(structuredContent);
      for (const fact of text) expect(firstTextContent(result)).toContain(fact);
    },
  );
});
