// Hand-written tools for a customer's own Sanka Support tickets (sanka-api
// docs/specs/support-chat/api.md). Customers read their own tickets in the connected workspace,
// plus tickets a teammate shared. They see open/closed and who answered (Sanka AI or Sanka Support),
// never the internal status, the assignee or a staff member's name. They cannot reply from an AI
// client. Sanka staff work these tickets as Inquiries of Sanka's own workspace with the inquiry
// tools (inquiry-tools.ts), under that workspace's Inquiries permissions.
import { envelopeData, readApiFailure } from './desk-tools';
import { ATTACHMENT_PAGE_SCHEMA, attachmentPreviewResult, readAttachmentPage } from './support-attachments';
import { readRecord, readString } from './tool-factories';
import { requireAuthentication } from './tool-auth';
import { asErrorResult, McpRequestContext, McpTool, ToolCallResult } from './types';

type ToolArgs = Record<string, unknown> | undefined;
type JsonRecord = Record<string, unknown>;

const CUSTOMER_PATH = '/api/v2/support';
const CUSTOMER_THREADS_PATH = `${CUSTOMER_PATH}/threads`;
const ATTACHMENTS_PATH = `${CUSTOMER_PATH}/attachments`;

const CUSTOMER_LIST_MAX = 50;
const MESSAGES_DEFAULT = 30;
const MESSAGES_MAX = 200;
const STATE_FILTERS = ['open', 'closed', 'all'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Who wrote a message, as the reader is allowed to know it.
const ROLE_LABELS: Record<string, string> = {
  user: 'customer',
  ai: 'Sanka AI',
  presentation: 'Sanka AI',
  human: 'Sanka Support',
};

const OUTPUT_SCHEMA = {
  type: 'object' as const,
  additionalProperties: true,
  properties: { message: { type: 'string' } },
};

const result = (data: JsonRecord, lines: string[]): ToolCallResult => {
  const message = lines.join('\n');
  return { content: [{ type: 'text', text: message }], structuredContent: { ...data, message } };
};

const records = (value: unknown): JsonRecord[] =>
  (Array.isArray(value) ? value : []).map(readRecord).filter((item): item is JsonRecord => !!item);

const clampInt = (value: unknown, fallback: number, max: number): number =>
  typeof value === 'number' && Number.isInteger(value) ? Math.min(Math.max(value, 1), max) : fallback;

const pickEnum = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;

const messageAttachments = (message: JsonRecord): JsonRecord => {
  const attachments = records(message['attachments']);
  const names = attachments
    .map((attachment) => readString(attachment['file_name']))
    .filter((name): name is string => !!name);
  const files = attachments.flatMap((attachment) => {
    const id = readString(attachment['id']);
    if (!id) return [];
    return [
      {
        id,
        file_name: readString(attachment['file_name']) || id,
        content_type: readString(attachment['content_type']) ?? '',
        size: attachment['size'] ?? null,
      },
    ];
  });
  return {
    ...(names.length ? { attachments: names } : undefined),
    ...(files.length ? { attachment_files: files } : undefined),
  };
};

// The latest messages, oldest first, and whether earlier ones were left out.
const lastMessages = (messages: JsonRecord[], max: number) => ({
  messages: messages.slice(-max),
  omitted: Math.max(messages.length - max, 0),
});

// Whether Sanka (AI or Support) has answered, and who the ticket now waits for.
const replySummary = (messages: JsonRecord[]) => {
  const fromSanka = messages.filter((message) => readString(message['role']) !== 'user');
  const last = messages[messages.length - 1];
  const lastRole = readString(last?.['role']);
  return {
    replied_by_sanka_ai: fromSanka.some(
      (message) => ROLE_LABELS[readString(message['role']) ?? ''] === 'Sanka AI',
    ),
    replied_by_sanka_support: fromSanka.some((message) => readString(message['role']) === 'human'),
    last_reply_from: lastRole ? ROLE_LABELS[lastRole] ?? lastRole : null,
    waiting_on:
      !last ? 'sanka'
      : lastRole === 'user' ? 'sanka'
      : 'customer',
  };
};

type FailureCopy = { notFound: string; forbidden: string; write: boolean };

// A 4xx answer becomes a tool error the model can act on; anything else is left to the server.
const supportErrorResult = (error: unknown, copy: FailureCopy): ToolCallResult | undefined => {
  const failure = readApiFailure(error);
  const status = failure?.status ?? readRecord(error)?.['status'];
  if (typeof status !== 'number' || status >= 500) return undefined;
  const hint =
    status === 404 ? copy.notFound
    : status === 403 ? copy.forbidden
    : '';
  const prefix = copy.write ? 'Nothing was changed' : 'Could not read support tickets';
  const text = `${prefix} (${failure?.code || status}): ${failure?.message ?? 'Request refused.'}${
    hint ? ` ${hint}` : ''
  }`;
  return {
    content: [{ type: 'text', text }],
    isError: true,
    structuredContent: {
      ok: false,
      status: 'error',
      status_code: status,
      code: failure?.code,
      message: text,
      ctx_id: failure?.ctxID,
    },
  };
};

const CUSTOMER_NOT_FOUND =
  'Only tickets you opened, or that a teammate shared, in the connected workspace can be read. A ticket in another workspace needs switch_workspace first; support_list_my_tickets lists the ones you can read.';

type SupportToolDefinition = {
  name: string;
  title: string;
  description: string;
  operation: 'read' | 'write';
  httpMethod: 'get' | 'post' | 'patch';
  httpPath: string;
  operationId: string;
  inputSchema: McpTool['tool']['inputSchema'];
  destructive?: boolean;
  idempotent?: boolean;
  failure: FailureCopy;
  run: (reqContext: McpRequestContext, args: ToolArgs) => Promise<ToolCallResult>;
};

const defineSupportTool = (definition: SupportToolDefinition): McpTool => ({
  metadata: {
    resource: 'support_tickets',
    operation: definition.operation,
    tags: ['support'],
    httpMethod: definition.httpMethod,
    httpPath: definition.httpPath,
    operationId: definition.operationId,
  },
  tool: {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    inputSchema: definition.inputSchema,
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: definition.title,
      readOnlyHint: definition.operation === 'read',
      destructiveHint: definition.destructive ?? false,
      ...(definition.idempotent !== undefined ? { idempotentHint: definition.idempotent } : undefined),
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({ reqContext, toolTitle: definition.title });
    if (authError) return authError;
    try {
      return await definition.run(reqContext, args);
    } catch (error) {
      const failure = supportErrorResult(error, definition.failure);
      if (failure) return failure;
      throw error;
    }
  },
});

export const supportReadMyAttachmentTool = defineSupportTool({
  name: 'support_read_my_attachment',
  title: 'Read my Sanka Support attachment',
  description:
    'Read one PDF or image attachment from a Sanka Support message. Pass attachment_files[].id from support_get_my_ticket. Images are shown directly (PNG, JPEG, GIF or WebP up to 4 MiB). PDFs up to 25 MiB are rendered one page at a time, including scans. Start with page 1.',
  operation: 'read',
  httpMethod: 'get',
  httpPath: `${ATTACHMENTS_PATH}/{attachment_id}/download`,
  operationId: 'download_support_attachment_api_v2_support_attachments__attachment_id__download_get',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['attachment_id'],
    properties: {
      attachment_id: { type: 'string', description: 'The attachment UUID from the ticket message.' },
      page: ATTACHMENT_PAGE_SCHEMA,
    },
  },
  failure: { notFound: CUSTOMER_NOT_FOUND, forbidden: CUSTOMER_NOT_FOUND, write: false },
  run: async (reqContext, args) => {
    const id = readString(args?.['attachment_id']);
    if (!id || !UUID.test(id))
      return asErrorResult('`attachment_id` must be a UUID from the ticket message.');
    const page = readAttachmentPage(args?.['page']);
    if (typeof page !== 'number') return page;
    const response = await reqContext.client.get(`${ATTACHMENTS_PATH}/${id}/download`).asResponse();
    return attachmentPreviewResult(response, id, page);
  },
});

// ---------------------------------------------------------------- customer tools

// What a customer may see of a ticket: no internal status, assignee or AI triage fields.
const customerTicket = (thread: JsonRecord): JsonRecord => ({
  id: readString(thread['id']),
  title: readString(thread['title']) ?? '',
  ticket_state: readString(thread['ticket_state']) ?? 'open',
  closed_at: thread['ticket_closed_at'] ?? null,
  channel: readString(thread['channel_label']) ?? readString(thread['primary_transport']) ?? null,
  shared_to_workspace: thread['shared_to_workspace'] === true,
  opened_by_you: thread['can_share'] === true,
  last_message_at: thread['last_message_at'] ?? null,
  updated_at: thread['updated_at'] ?? null,
  unread: thread['unread'] === true,
  ...(readString(thread['preview']) ? { preview: readString(thread['preview']) } : undefined),
});

const customerMessage = (message: JsonRecord): JsonRecord => {
  const role = readString(message['role']) ?? '';
  const author = readRecord(message['author']);
  return {
    id: readString(message['id']),
    from: ROLE_LABELS[role] ?? role,
    // Staff replies carry no author: customers see Sanka Support, not the person.
    ...(role === 'user' && author ?
      { author_name: readString(author['name']) || readString(author['email']) || null }
    : undefined),
    content: readString(message['content']) ?? '',
    created_at: message['created_at'] ?? null,
    ...messageAttachments(message),
  };
};

export const supportListMyTicketsTool = defineSupportTool({
  name: 'support_list_my_tickets',
  title: 'List my Sanka Support tickets',
  description:
    "List the Sanka Support tickets the connected user opened, plus tickets a teammate shared, in the connected workspace, newest first: id, title, open or closed, channel and whether there is an unread reply. Read only: replying is done in Sanka. Not for Sanka Bot IT requests (desk_*) or Flow ticket records. Use support_get_my_ticket for one ticket's conversation. Tickets in another workspace need switch_workspace first.",
  operation: 'read',
  httpMethod: 'get',
  httpPath: CUSTOMER_THREADS_PATH,
  operationId: 'list_support_threads_api_v2_support_threads_get',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      state: { type: 'string', enum: [...STATE_FILTERS], description: 'open (the default), closed or all.' },
      query: { type: 'string', maxLength: 200, description: 'Optional text in the title or latest message.' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: CUSTOMER_LIST_MAX,
        description: `Tickets to return, up to ${CUSTOMER_LIST_MAX} (default 20).`,
      },
    },
  },
  failure: { notFound: CUSTOMER_NOT_FOUND, forbidden: CUSTOMER_NOT_FOUND, write: false },
  run: async (reqContext, args) => {
    const state = pickEnum(args?.['state'], STATE_FILTERS) ?? 'open';
    const query = readString(args?.['query']);
    const limit = clampInt(args?.['limit'], 20, CUSTOMER_LIST_MAX);
    const data = envelopeData(
      await reqContext.client.get(CUSTOMER_THREADS_PATH, { query: query ? { q: query } : {} }),
    );
    const tickets = records(data['threads'])
      .map(customerTicket)
      .filter((ticket) => state === 'all' || ticket['ticket_state'] === state)
      .slice(0, limit);
    const lines =
      tickets.length ?
        [
          `${tickets.length} ${state === 'all' ? '' : `${state} `}support ticket(s):`,
          ...tickets.map(
            (ticket) =>
              `- "${ticket['title']}" · ${ticket['ticket_state']}${
                ticket['unread'] ? ' · unread reply' : ''
              } · id ${ticket['id']}`,
          ),
        ]
      : [`No ${state === 'all' ? '' : `${state} `}support tickets in this workspace.`];
    return result({ tickets, state }, lines);
  },
});

export const supportGetMyTicketTool = defineSupportTool({
  name: 'support_get_my_ticket',
  title: 'Get my Sanka Support ticket',
  description:
    'Read one Sanka Support ticket the connected user can see: open or closed, whether Sanka AI or Sanka Support has replied, who it now waits for, its closing and reopening history and the conversation (latest messages first trimmed to max_messages). Read only. Pass the ticket id from support_list_my_tickets. Read files listed in message attachment_files with support_read_my_attachment.',
  operation: 'read',
  httpMethod: 'get',
  httpPath: `${CUSTOMER_THREADS_PATH}/{thread_id}`,
  operationId: 'support_thread_detail_api_v2_support_threads__thread_id__get',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['ticket_id'],
    properties: {
      ticket_id: { type: 'string', description: 'The ticket id (a UUID) from support_list_my_tickets.' },
      max_messages: {
        type: 'integer',
        minimum: 1,
        maximum: MESSAGES_MAX,
        description: `Latest messages to include (default ${MESSAGES_DEFAULT}).`,
      },
    },
  },
  failure: { notFound: CUSTOMER_NOT_FOUND, forbidden: CUSTOMER_NOT_FOUND, write: false },
  run: async (reqContext, args) => {
    const ticketId = readString(args?.['ticket_id']);
    if (!ticketId || !UUID.test(ticketId)) {
      return asErrorResult('`ticket_id` must be a ticket id (UUID) from support_list_my_tickets.');
    }
    const max = clampInt(args?.['max_messages'], MESSAGES_DEFAULT, MESSAGES_MAX);
    const data = envelopeData(
      await reqContext.client.get(`${CUSTOMER_THREADS_PATH}/${encodeURIComponent(ticketId)}`),
    );
    const ticket = customerTicket(readRecord(data['thread']) ?? {});
    const allMessages = records(data['messages']);
    const summary = replySummary(allMessages);
    const { messages, omitted } = lastMessages(allMessages, max);
    const history = records(data['ticket_events']).map((event) => ({
      type: readString(event['type']),
      by: readString(event['by']),
      at: event['created_at'] ?? null,
    }));
    const lines = [
      `"${ticket['title']}" is ${ticket['ticket_state']}.`,
      summary.replied_by_sanka_support ? 'Sanka Support has replied.'
      : summary.replied_by_sanka_ai ? 'Sanka AI has replied; Sanka Support has not yet.'
      : 'No reply from Sanka yet.',
      summary.waiting_on === 'sanka' ? 'It waits for Sanka.' : 'The latest message is from Sanka.',
      `${messages.length} message(s)${omitted ? `, ${omitted} earlier omitted` : ''}.`,
    ];
    return result(
      {
        ticket: { ...ticket, ...summary },
        history,
        messages: messages.map(customerMessage),
        omitted_messages: omitted,
      },
      lines,
    );
  },
});

export const supportTools: McpTool[] = [
  supportListMyTicketsTool,
  supportGetMyTicketTool,
  supportReadMyAttachmentTool,
];
