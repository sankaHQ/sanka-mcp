// Hand-written tools for Inquiries: the chat-based Flow object a host workspace uses to talk with its
// own customers (sanka-api app/api/v2/inquiries). Each tool maps onto one /api/v2/inquiries route.
// Inquiries live in Messages next to the provider threads (Gmail, Outlook, SMS, LINE, WhatsApp);
// update_workspace_message_thread moves a provider thread through the same stages and external
// statuses (PATCH /api/v2/workspace/messages/inbox/items/message/{id}).
// Sanka's own support runs on Inquiries too: Sanka staff work the tickets customers open in Sanka as
// inquiries of Sanka's workspace with these tools, under that workspace's Inquiries permissions.
// Inquiries are not Flow Tickets (internal work tracking, the ticket tools), Sanka Bot tickets (IT
// requests, desk_*) or the user's own Sanka Support tickets (support_*). Model keys are never readable
// or writable here.
import { createHash, randomUUID } from 'node:crypto';

import { envelopeData, readApiFailure } from './desk-tools';
import {
  ATTACHMENT_PAGE_SCHEMA,
  attachmentPreviewResult,
  readAttachmentPage,
  readUploadAttachments,
  UPLOAD_ATTACHMENTS_SCHEMA,
  type UploadAttachment,
} from './support-attachments';
import { readRecord, readString } from './tool-factories';
import { requireAuthentication } from './tool-auth';
import { asErrorResult, McpRequestContext, McpTool, ToolCallResult } from './types';

type ToolArgs = Record<string, unknown> | undefined;
type JsonRecord = Record<string, unknown>;

const PATH = '/api/v2/inquiries';
const INBOX_PATH = '/api/v2/workspace/messages/inbox';
const AGENTS_PATH = `${PATH}/settings/agents`;
const WORKSPACE_USERS_PATH = '/api/v2/workspace-users';
const KNOWLEDGE_PATH = `${PATH}/settings/knowledge`;
const FEATURE_REQUESTS_PATH = `${PATH}/feature-requests`;

const LIST_MAX = 100;
const MESSAGES_DEFAULT = 30;
const MESSAGES_MAX = 200;
const BODY_MAX_LENGTH = 20000;
const TITLE_MAX_LENGTH = 300;
// Base64 expands the file and must fit inside the HTTP MCP JSON body limit (16 MiB).
const KNOWLEDGE_FILE_MAX_BYTES = 8 * 1024 * 1024;
const KNOWLEDGE_FILE_MAX_BASE64 = Math.ceil(KNOWLEDGE_FILE_MAX_BYTES / 3) * 4;

const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
const STATES = ['open', 'closed'] as const;
const VISIBILITIES = ['public', 'internal'] as const;
const FEATURE_REQUEST_STATUSES = [
  'new',
  'under_review',
  'public',
  'roadmap',
  'completed',
  'archived',
] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DISPLAY_ID = /^(?:INQ-|#)?(\d{1,9})$/i;
// A list query that names one inquiry: its UUID or a prefixed display id (bare digits stay a text
// search, since account identifiers such as a Sanka workspace code are digits too).
const PREFIXED_DISPLAY_ID = /^(?:INQ-|#)(\d{1,9})$/i;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

const OUTPUT_SCHEMA = {
  type: 'object' as const,
  additionalProperties: true,
  properties: { message: { type: 'string' } },
};

const INQUIRY_ID_SCHEMA = {
  type: 'string',
  minLength: 1,
  maxLength: 64,
  description: 'The inquiry: its id (UUID) or its display id, such as INQ-42.',
};
const UUID_SCHEMA = (description: string) => ({ type: 'string', pattern: UUID.source, description });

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

const clip = (text: unknown, max = 80): string => {
  const value = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

// What the model should do next for the codes the Inquiries routes return.
const ERROR_HINTS: Record<string, string> = {
  INQUIRIES_NOT_ENABLED:
    'This workspace has not enabled Inquiries, so it has no inquiries to read or change. A workspace admin can turn Inquiries on in Sanka. Do not use the Flow ticket, desk_* or support_* tools instead.',
  INQUIRY_NOT_FOUND:
    'No inquiry with that id is visible to the connected user in this workspace; list_inquiries finds one by INQ number, requester, account or text.',
  INQUIRY_STAGE_NOT_FOUND: 'Take stage_id from list_inquiry_pipelines.',
  INQUIRY_EXTERNAL_STATUS_NOT_FOUND: 'Take external_status_id from list_inquiry_pipelines.',
  INQUIRY_PIPELINE_NOT_FOUND:
    'Take pipeline ids from list_inquiry_pipelines (ticket pipelines from list_ticket_pipelines).',
  INQUIRY_ASSIGNEE_NOT_MEMBER:
    'The assignee must be a user of this workspace; list_inquiry_agents lists who inquiries can be assigned to.',
  INQUIRY_ATTACHMENT_NOT_FOUND:
    'Take attachment ids from attachment_files in get_inquiry; the file may have been removed.',
  INQUIRY_TOO_MANY_ATTACHMENTS: 'Attach at most five files to one message.',
  INQUIRY_ATTACHMENT_TOO_LARGE: 'Send a smaller file.',
  FEATURE_REQUEST_NOT_FOUND: 'list_feature_requests lists the feature request ids.',
  MESSAGE_STAGE_NOT_FOUND: 'Pass a stage of this workspace by name, internal value or id.',
  MESSAGE_EXTERNAL_STATUS_NOT_FOUND: 'Pass an external status of this workspace by name or id.',
  MESSAGE_ASSIGNEE_NOT_MEMBER: 'The assignee must be a user of this workspace.',
};
const FORBIDDEN_HINT =
  "The connected user's role does not allow this on Inquiries; a workspace admin grants it in Users & access.";

const sentence = (text: string): string => (/[.!?。]$/.test(text) ? text : `${text}.`);

// A 4xx answer becomes a tool error the model can act on; anything else is left to the server.
const inquiryErrorResult = (error: unknown, write: boolean): ToolCallResult | undefined => {
  const failure = readApiFailure(error);
  const status = failure?.status ?? readRecord(error)?.['status'];
  if (typeof status !== 'number' || status >= 500) return undefined;
  const hint = ERROR_HINTS[failure?.code ?? ''] ?? (status === 403 ? FORBIDDEN_HINT : '');
  const prefix = write ? 'Nothing was changed' : 'Could not read Inquiries';
  const text = `${prefix} (${failure?.code || status}): ${sentence(failure?.message ?? 'Request refused.')}${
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

type InquiryToolDefinition = {
  /** Defaults to inquiries; the Messages status tool is a workspace_messages tool. */
  resource?: 'inquiries' | 'workspace_messages';
  name: string;
  title: string;
  description: string;
  operation: 'read' | 'write';
  httpMethod: 'get' | 'post' | 'patch' | 'delete';
  httpPath: string;
  inputSchema: McpTool['tool']['inputSchema'];
  destructive?: boolean;
  idempotent?: boolean;
  run: (reqContext: McpRequestContext, args: ToolArgs) => Promise<ToolCallResult>;
};

const defineInquiryTool = (definition: InquiryToolDefinition): McpTool => ({
  metadata: {
    resource: definition.resource ?? 'inquiries',
    operation: definition.operation,
    tags: [definition.resource ?? 'inquiries'],
    httpMethod: definition.httpMethod,
    httpPath: definition.httpPath,
    operationId: `mcp.${definition.resource ?? 'inquiries'}.${definition.name}`,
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
      const failure = inquiryErrorResult(error, definition.operation === 'write');
      if (failure) return failure;
      throw error;
    }
  },
});

// The record routes take the inquiry UUID. A display id (INQ-42, #42 or 42) is looked up first
// with an exact filter on the record engine's display id, archived inquiries included.
const resolveInquiryId = async (
  reqContext: McpRequestContext,
  args: ToolArgs,
): Promise<string | ToolCallResult> => {
  const ref = readString(args?.['inquiry_id']);
  if (!ref) return asErrorResult('`inquiry_id` is required.');
  if (UUID.test(ref)) return ref.toLowerCase();
  const number = DISPLAY_ID.exec(ref)?.[1];
  if (!number) return asErrorResult('`inquiry_id` must be a UUID or a display id such as INQ-42.');
  const page = envelopeData(
    await reqContext.client.get(PATH, {
      query: {
        filters: JSON.stringify([
          {
            field: { field_id: 'standard:formatted_inquiry_id' },
            operator: 'equals',
            value: `INQ-${Number(number)}`,
          },
        ]),
        include_archived: true,
        limit: 1,
      },
    }),
  );
  const id = readString(records(page['items'])[0]?.['id']);
  return (
    id ??
    asErrorResult(`No inquiry INQ-${Number(number)} in this workspace. ${ERROR_HINTS['INQUIRY_NOT_FOUND']}`)
  );
};

const inquiryPath = (id: string) => `${PATH}/${encodeURIComponent(id)}`;

// "me" is the connected user's auth user id.
const connectedUserId = async (reqContext: McpRequestContext): Promise<number | ToolCallResult> => {
  const user = readRecord(envelopeData(await reqContext.client.get('/api/v2/auth/session'))['user']);
  return typeof user?.['id'] === 'number' ?
      user['id']
    : asErrorResult('Could not resolve "me" to the connected Sanka user.');
};

type AssigneeRef = 'me' | number | null | { email: string };

// "unassigned" is null, digits a user id, "me" the connected user, an e-mail a person to look up;
// undefined when not passed.
const readAssignee = (args: ToolArgs): AssigneeRef | undefined | ToolCallResult => {
  if (args?.['assignee'] === undefined) return undefined;
  const assignee = readString(args['assignee'])?.trim().toLowerCase();
  if (assignee === 'unassigned') return null;
  if (assignee === 'me') return 'me';
  if (assignee && /^\d{1,12}$/.test(assignee)) return Number(assignee);
  if (assignee && assignee.length <= 320 && EMAIL.test(assignee)) return { email: assignee };
  return asErrorResult('`assignee` must be "me", a user id, an e-mail address or "unassigned".');
};
const isToolResult = (value: unknown): value is ToolCallResult =>
  !!value && typeof value === 'object' && 'content' in value;

const ASSIGNEE_SCHEMA = (description: string) => ({ type: 'string', maxLength: 320, description });

type AssignableUser = {
  user_id: number;
  name: string | null;
  email: string | null;
  is_active: boolean;
  open_count?: number | null;
  max_open?: number | null;
};

const isForbidden = (error: unknown): boolean =>
  (readApiFailure(error)?.status ?? readRecord(error)?.['status']) === 403;

const matchesQuery = (user: AssignableUser, query: string | undefined): boolean =>
  !query ||
  [user.name, user.email, String(user.user_id)].some((value) =>
    (value ?? '').toLowerCase().includes(query.toLowerCase()),
  );

// Who an inquiry can be assigned to: the Inquiries agents (round-robin list, needs the Inquiries
// settings permission), or else the workspace's active users, which any assignee may be.
const readAssignables = async (
  reqContext: McpRequestContext,
  query?: string,
): Promise<{ source: 'inquiry_agents' | 'workspace_users'; users: AssignableUser[] }> => {
  try {
    const data = envelopeData(await reqContext.client.get(AGENTS_PATH));
    const users = records(data['agents'])
      .flatMap((agent): AssignableUser[] =>
        typeof agent['user_id'] === 'number' ?
          [
            {
              user_id: agent['user_id'],
              name: readString(agent['name']) ?? null,
              email: readString(agent['email']) ?? null,
              is_active: agent['is_active'] === true,
              open_count: typeof agent['open_count'] === 'number' ? agent['open_count'] : null,
              max_open: typeof agent['max_open'] === 'number' ? agent['max_open'] : null,
            },
          ]
        : [],
      )
      .filter((user) => matchesQuery(user, query));
    return { source: 'inquiry_agents', users };
  } catch (error) {
    if (!isForbidden(error)) throw error;
  }
  const response = readRecord(
    await reqContext.client.get(WORKSPACE_USERS_PATH, {
      query: { status: 'active', page_size: 100, ...(query ? { q: query } : undefined) },
    }),
  );
  const users = records(response?.['data']).flatMap((member): AssignableUser[] =>
    typeof member['user_id'] === 'number' ?
      [
        {
          user_id: member['user_id'],
          name: readString(member['name']) ?? null,
          email: readString(member['email']) ?? null,
          is_active: member['login_blocked'] !== true,
        },
      ]
    : [],
  );
  return { source: 'workspace_users', users };
};

// The auth user id (or null for unassigned) an assignee reference names.
const resolveAssignee = async (
  reqContext: McpRequestContext,
  ref: AssigneeRef,
): Promise<number | null | ToolCallResult> => {
  if (ref === null || typeof ref === 'number') return ref;
  if (ref === 'me') return connectedUserId(reqContext);
  const { users } = await readAssignables(reqContext, ref.email);
  const user = users.find((candidate) => candidate.email?.toLowerCase() === ref.email);
  return (
    user?.user_id ??
    asErrorResult(
      `No user of this workspace has the e-mail ${ref.email}; list_inquiry_agents lists who inquiries can be assigned to.`,
    )
  );
};

// An external status id, or "stage" to follow the stage again (null on the API).
const EXTERNAL_STATUS_ID = new RegExp(`^(?:stage|${UUID.source.slice(1, -1)})$`, 'i');

// ---------------------------------------------------------------- shapes

const userName = (user: JsonRecord | undefined): string | null =>
  user ? readString(user['name']) ?? readString(user['email']) ?? String(user['user_id'] ?? '') : null;

// One list row: the columns an agent scans, from the flattened record properties.
const listRow = (item: JsonRecord): JsonRecord => {
  const p = readRecord(item['properties']) ?? {};
  return {
    id: readString(item['id']),
    record_id: p['record_id'] ?? null,
    title: p['title'] ?? '',
    stage: p['stage'] ?? null,
    stage_id: p['stage_id'] ?? null,
    external_status: p['external_status'] ?? null,
    external_status_id: p['external_status_id'] ?? null,
    priority: p['priority'] ?? null,
    assignee: p['assignee'] ?? null,
    assignee_user_id: p['assignee_user_id'] ?? null,
    requester_name: p['requester_name'] ?? null,
    requester_email: p['requester_email'] ?? null,
    account_name: p['account_name'] ?? null,
    account_external_id: p['account_external_id'] ?? null,
    channel_id: p['channel_id'] ?? null,
    closed_for_requester: p['closed_for_requester'] === true,
    needs_human: p['needs_human'] === true,
    has_unread: p['has_unread'] === true,
    archived: readString(item['status']) === 'archived',
    last_message_at: p['last_message_at'] ?? null,
    updated_at: p['updated_at'] ?? null,
  };
};

const featureRequest = (item: JsonRecord): JsonRecord => ({
  id: readString(item['id']),
  title: readString(item['title']) ?? '',
  status: readString(item['status']) ?? null,
  upvotes: item['upvotes_count'] ?? 0,
  linked_inquiries: item['linked_inquiry_count'] ?? 0,
  updated_at: item['updated_at'] ?? null,
});

const inquiryDetail = (data: JsonRecord): JsonRecord => {
  const stage = readRecord(data['stage']);
  const status = readRecord(data['external_status']);
  return {
    id: readString(data['id']),
    record_id: data['record_id'] ?? null,
    title: readString(data['title']) ?? '',
    archived: readString(data['status']) === 'archived',
    pipeline_id: data['pipeline_id'] ?? null,
    stage: stage ? { id: stage['id'], name: stage['name'], outcome: stage['outcome'] } : null,
    external_status: status ? { id: status['id'], name: status['name'], kind: status['kind'] } : null,
    closed_for_requester: data['closed_for_requester'] === true,
    priority: data['priority'] ?? null,
    assignee: readRecord(data['assignee']) ?? null,
    requester: readRecord(data['requester']) ?? {},
    account: readRecord(data['account']) ?? {},
    requester_context: readRecord(data['requester_context']) ?? {},
    capture: readRecord(data['capture']) ?? {},
    channel_id: data['channel_id'] ?? null,
    channel: readString(data['primary_transport']) ?? null,
    ai_state: readString(data['ai_state']) ?? 'off',
    needs_human: data['needs_human'] === true,
    custom_fields: readRecord(data['custom_fields']) ?? {},
    linked_feature_requests: records(data['linked_feature_requests']).map(featureRequest),
    first_response_at: data['first_response_at'] ?? null,
    resolved_at: data['resolved_at'] ?? null,
    last_message_at: data['last_message_at'] ?? null,
    created_at: data['created_at'] ?? null,
    updated_at: data['updated_at'] ?? null,
  };
};

// Who wrote a message, from the role the agent timeline gives it (records.py _MESSAGE_ROLE_LABELS).
const MESSAGE_FROM: Record<string, string> = { requester: 'requester', agent: 'agent', ai: 'AI' };

// A timeline item. Internal notes never reach the requester and are marked so.
const timelineItem = (item: JsonRecord): JsonRecord => {
  const kind = readString(item['kind']);
  if (kind === 'event') {
    return {
      kind,
      event_type: item['event_type'] ?? null,
      by: userName(readRecord(item['actor'])),
      source: item['source'] ?? null,
      payload: readRecord(item['payload']) ?? {},
      at: item['created_at'] ?? null,
    };
  }
  const files = records(item['attachments']);
  const attachments = files
    .map((file) => readString(file['file_name']))
    .filter((name): name is string => !!name);
  // Ids for read_inquiry_attachment; the API's download_url is internal to the web app.
  const attachmentFiles = files.flatMap((file) => {
    const id = readString(file['id']);
    return id ?
        [
          {
            id,
            file_name: readString(file['file_name']) || id,
            content_type: readString(file['content_type']) ?? '',
            size: file['size'] ?? null,
          },
        ]
      : [];
  });
  return {
    kind,
    id: readString(item['id']),
    internal: kind === 'note',
    from: kind === 'note' ? 'internal note' : MESSAGE_FROM[readString(item['role']) ?? ''] ?? 'agent',
    author: userName(readRecord(item['author'])),
    body: readString(item['body']) ?? '',
    at: item['created_at'] ?? null,
    ...(attachments.length ? { attachments } : undefined),
    ...(attachmentFiles.length ? { attachment_files: attachmentFiles } : undefined),
  };
};

const labelOf = (row: JsonRecord): string => `${row['record_id'] ?? row['id']} "${clip(row['title'])}"`;

// "who (account, account id)" for a list line.
const requesterLabel = (row: JsonRecord): string => {
  const account = [row['account_name'], row['account_external_id']].filter(Boolean).join(', ');
  return `${row['requester_email'] ?? row['requester_name'] ?? '?'}${account ? ` (${account})` : ''}`;
};

// A list row from the record read, for a list query that names one inquiry.
const detailRow = (detail: JsonRecord): JsonRecord => {
  const stage = readRecord(detail['stage']);
  const status = readRecord(detail['external_status']);
  const assignee = readRecord(detail['assignee']);
  const requester = readRecord(detail['requester']) ?? {};
  const account = readRecord(detail['account']) ?? {};
  return {
    id: detail['id'],
    record_id: detail['record_id'],
    title: detail['title'],
    stage: stage?.['name'] ?? null,
    stage_id: stage?.['id'] ?? null,
    external_status: status?.['name'] ?? null,
    external_status_id: status?.['id'] ?? null,
    priority: detail['priority'],
    assignee: assignee ? userName(assignee) : null,
    assignee_user_id: assignee?.['user_id'] ?? null,
    requester_name: requester['name'] ?? null,
    requester_email: requester['email'] ?? null,
    account_name: account['name'] ?? null,
    account_external_id: account['external_id'] ?? null,
    channel_id: detail['channel_id'],
    closed_for_requester: detail['closed_for_requester'],
    needs_human: detail['needs_human'],
    has_unread: false,
    archived: detail['archived'],
    last_message_at: detail['last_message_at'],
    updated_at: detail['updated_at'],
  };
};

// list_inquiries for a UUID or INQ-n: that inquiry (archived too), or none.
const listOneInquiry = async (reqContext: McpRequestContext, ref: string): Promise<ToolCallResult> => {
  const id = await resolveInquiryId(reqContext, { inquiry_id: ref });
  let row: JsonRecord | undefined;
  if (typeof id === 'string') {
    try {
      row = detailRow(inquiryDetail(envelopeData(await reqContext.client.get(inquiryPath(id)))));
    } catch (error) {
      if (readApiFailure(error)?.status !== 404 && readRecord(error)?.['status'] !== 404) throw error;
    }
  }
  if (!row) {
    return result({ inquiries: [], total: 0, page: 1, has_more: false }, [
      `No inquiry ${ref} in this workspace.`,
    ]);
  }
  return result({ inquiries: [row], total: 1, page: 1, has_more: false }, [
    `1 inquiry:`,
    `- ${labelOf(row)} · ${row['stage'] ?? 'no stage'} · requester sees ${
      row['external_status'] ?? '?'
    } · ${requesterLabel(row)} · ${row['assignee'] ?? 'unassigned'} · id ${row['id']}`,
  ]);
};

// ---------------------------------------------------------------- reads

export const listInquiriesTool = defineInquiryTool({
  name: 'list_inquiries',
  title: 'List inquiries',
  description:
    "List the workspace's Inquiries, the conversations its own customers start through Sanka's channels (chat widget, hosted link, e-mail, API or in-app); they appear in Messages next to the Gmail, Outlook, SMS, LINE and WhatsApp threads (list_workspace_messages). Newest activity first: display id, title, stage, the status the requester sees, priority, assignee, requester and account. A query that is an inquiry id (UUID) or display id (INQ-42) returns that inquiry, archived or not. Filter by state (open or closed), stage_id or external_status_id (from list_inquiry_pipelines), assignee, the host's account or requester identifier, channel, priority or text. To count, pass limit 1 and read total (per stage: one call per stage_id). In Sanka's own workspace these are the Sanka Support tickets customers open in Sanka: account_external_id is the asking customer's Sanka workspace code (such as 76604258) and the account is that workspace. Not for Flow ticket records (list_tickets) or Sanka Bot IT requests (desk_*); a user's own tickets with Sanka Support, seen as the customer, are support_list_my_tickets.",
  operation: 'read',
  httpMethod: 'get',
  httpPath: PATH,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: {
        type: 'string',
        maxLength: 200,
        description:
          'Text in the title, the messages, the requester name or e-mail, the account or identifiers, matched as one phrase (use one short word to find more); internal notes are not searched. Or an inquiry id (UUID) or display id (INQ-42) to fetch that one inquiry.',
      },
      stage_id: UUID_SCHEMA('A stage id from list_inquiry_pipelines.'),
      external_status_id: UUID_SCHEMA(
        'An external (requester-facing) status id from list_inquiry_pipelines.',
      ),
      state: {
        type: 'string',
        enum: [...STATES],
        description:
          'open: every inquiry not finished yet, whatever its stage (Open, In progress, Pending). closed: those in a solved, closed or final stage.',
      },
      assignee: ASSIGNEE_SCHEMA(
        '"me", "unassigned", a user id or an e-mail address (list_inquiry_agents lists who).',
      ),
      account_external_id: {
        type: 'string',
        maxLength: 255,
        description:
          "Only one customer's inquiries: that customer company's id in the host's own system (in Sanka's own workspace, the customer's Sanka workspace code). Never the code of the workspace being searched; leave it out to search every customer.",
      },
      requester_external_id: {
        type: 'string',
        maxLength: 255,
        description: "The host's own identifier for the person asking.",
      },
      channel_id: UUID_SCHEMA('An Inquiries channel id.'),
      priority: { type: 'string', enum: [...PRIORITIES] },
      include_archived: { type: 'boolean', description: 'Include archived inquiries (default false).' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: LIST_MAX,
        description: `Inquiries per page, up to ${LIST_MAX} (default 25).`,
      },
      page: { type: 'integer', minimum: 1, maximum: 10000, description: 'Page number (default 1).' },
    },
  },
  run: async (reqContext, args) => {
    const text = readString(args?.['query'])?.trim() ?? '';
    if (UUID.test(text) || PREFIXED_DISPLAY_ID.test(text)) return listOneInquiry(reqContext, text);
    const query: Record<string, string | number | boolean> = {
      page: clampInt(args?.['page'], 1, 10000),
      page_size: clampInt(args?.['limit'], 25, LIST_MAX),
    };
    for (const [arg, param] of [
      ['query', 'q'],
      ['stage_id', 'stage_id'],
      ['external_status_id', 'external_status_id'],
      ['account_external_id', 'account_external_id'],
      ['requester_external_id', 'requester_external_id'],
      ['channel_id', 'channel_id'],
    ] as const) {
      const value = readString(args?.[arg]);
      if (value) query[param] = value;
    }
    const assignee = readAssignee(args);
    if (isToolResult(assignee)) return assignee;
    if (assignee !== undefined) {
      if (assignee === 'me') query['assignee_id'] = 'me';
      else {
        const userId = await resolveAssignee(reqContext, assignee);
        if (isToolResult(userId)) return userId;
        query['assignee_id'] = userId === null ? 'unassigned' : String(userId);
      }
    }
    const priority = pickEnum(args?.['priority'], PRIORITIES);
    if (priority) query['priority'] = priority;
    const state = pickEnum(args?.['state'], STATES);
    if (state) query['state'] = state;
    if (args?.['include_archived'] === true) query['include_archived'] = true;
    const data = envelopeData(await reqContext.client.get(PATH, { query }));
    const inquiries = records(data['items']).map(listRow);
    const total = Number(data['total'] ?? inquiries.length);
    const page = Number(query['page']);
    const hasMore = page * Number(query['page_size']) < total;
    const lines =
      inquiries.length ?
        [
          `${total} inquir${total === 1 ? 'y' : 'ies'}; page ${page}:`,
          ...inquiries.map(
            (row) =>
              `- ${labelOf(row)} · ${row['stage'] ?? 'no stage'} · requester sees ${
                row['external_status'] ?? '?'
              } · ${requesterLabel(row)} · ${row['assignee'] ?? 'unassigned'}${
                row['has_unread'] ? ' · unread' : ''
              } · id ${row['id']}`,
          ),
          ...(hasMore ? [`More on page ${page + 1}.`] : []),
        ]
      : ['No inquiries match.'];
    return result({ inquiries, total, page, has_more: hasMore }, lines);
  },
});

export const getInquiryTool = defineInquiryTool({
  name: 'get_inquiry',
  title: 'Get an inquiry',
  description:
    "Read one inquiry: stage and the status the requester sees, priority, assignee, the requester's identity (and whether it was verified), account, the context the host's app sent, the page it came from, custom fields, linked feature requests, and the conversation with internal notes marked internal: true (latest messages, trimmed to max_messages), with event history (stage, status and assignee changes). Files on messages and notes are listed under attachment_files; read one with read_inquiry_attachment. inquiry_id is the UUID or the display id (INQ-42). In Sanka's own workspace the account is the asking customer's Sanka workspace and requester_context carries its details. Requesters never see internal notes or stages.",
  operation: 'read',
  httpMethod: 'get',
  httpPath: `${PATH}/{inquiry_id}`,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['inquiry_id'],
    properties: {
      inquiry_id: INQUIRY_ID_SCHEMA,
      max_messages: {
        type: 'integer',
        minimum: 1,
        maximum: MESSAGES_MAX,
        description: `Latest timeline items to include (default ${MESSAGES_DEFAULT}).`,
      },
    },
  },
  run: async (reqContext, args) => {
    const id = await resolveInquiryId(reqContext, args);
    if (typeof id !== 'string') return id;
    const inquiry = inquiryDetail(envelopeData(await reqContext.client.get(inquiryPath(id))));
    const timeline = records(
      envelopeData(await reqContext.client.get(`${inquiryPath(id)}/messages`))['items'],
    );
    const max = clampInt(args?.['max_messages'], MESSAGES_DEFAULT, MESSAGES_MAX);
    const messages = timeline.slice(-max).map(timelineItem);
    const omitted = Math.max(timeline.length - max, 0);
    const requester = readRecord(inquiry['requester']) ?? {};
    const stage = readRecord(inquiry['stage']);
    const status = readRecord(inquiry['external_status']);
    const lines = [
      `${labelOf(inquiry)} · stage ${stage?.['name'] ?? '?'} · requester sees ${status?.['name'] ?? '?'}${
        inquiry['closed_for_requester'] ? ' · closed for the requester' : ''
      }.`,
      `Requester ${requester['email'] ?? requester['name'] ?? '?'} (${
        requester['identity_verified'] === true ? 'verified' : 'unverified'
      }); ${
        inquiry['assignee'] ? `assigned to ${userName(readRecord(inquiry['assignee']))}` : 'unassigned'
      }.`,
      `${messages.length} timeline item(s)${
        omitted ? `, ${omitted} earlier omitted` : ''
      }; internal notes are marked internal.`,
    ];
    return result({ inquiry, messages, omitted_messages: omitted }, lines);
  },
});

export const readInquiryAttachmentTool = defineInquiryTool({
  name: 'read_inquiry_attachment',
  title: 'Read an inquiry attachment',
  description:
    'Read one PDF or image file from an inquiry message or internal note. Pass the inquiry and an attachment_files[].id from get_inquiry. Images are shown directly (PNG, JPEG, GIF or WebP up to 4 MiB). PDFs up to 25 MiB are rendered one page at a time, including scans. Start with page 1.',
  operation: 'read',
  httpMethod: 'get',
  httpPath: `${PATH}/{inquiry_id}/attachments/{attachment_id}`,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['inquiry_id', 'attachment_id'],
    properties: {
      inquiry_id: INQUIRY_ID_SCHEMA,
      attachment_id: UUID_SCHEMA('An attachment_files[].id from get_inquiry.'),
      page: ATTACHMENT_PAGE_SCHEMA,
    },
  },
  run: async (reqContext, args) => {
    const attachmentId = readString(args?.['attachment_id']);
    if (!attachmentId || !UUID.test(attachmentId)) {
      return asErrorResult('`attachment_id` must be an attachment_files[].id from get_inquiry.');
    }
    const page = readAttachmentPage(args?.['page']);
    if (typeof page !== 'number') return page;
    const id = await resolveInquiryId(reqContext, args);
    if (typeof id !== 'string') return id;
    const response = await reqContext.client
      .get(`${inquiryPath(id)}/attachments/${encodeURIComponent(attachmentId)}`)
      .asResponse();
    return attachmentPreviewResult(response, attachmentId, page, { inquiry_id: id });
  },
});

export const listInquiryAgentsTool = defineInquiryTool({
  name: 'list_inquiry_agents',
  title: 'List inquiry agents',
  description:
    "List who inquiries can be assigned to: user id, name, e-mail, whether they take new inquiries (round-robin) and their open inquiries. These are the workspace's Inquiries agents, which needs the Inquiries settings permission; without it, the workspace's active users are listed instead (any of them can be an assignee). Pass a user id or e-mail as assignee to update_inquiry or list_inquiries.",
  operation: 'read',
  httpMethod: 'get',
  httpPath: AGENTS_PATH,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', maxLength: 200, description: 'Part of a name or e-mail address.' },
    },
  },
  run: async (reqContext, args) => {
    const query = readString(args?.['query'])?.trim() || undefined;
    const { source, users } = await readAssignables(reqContext, query);
    const lines =
      users.length ?
        [
          source === 'inquiry_agents' ?
            `${users.length} Inquiries agent(s):`
          : `${users.length} active workspace user(s) (the Inquiries agent list needs the Inquiries settings permission):`,
          ...users.map(
            (user) =>
              `- ${user.name ?? user.email ?? user.user_id}${
                user.email ? ` <${user.email}>` : ''
              } · user id ${user.user_id}${
                source === 'inquiry_agents' ?
                  ` · ${user.is_active ? 'takes new inquiries' : 'paused'} · ${user.open_count ?? 0} open`
                : ''
              }`,
          ),
        ]
      : ['No one matches.'];
    return result({ source, agents: users }, lines);
  },
});

export const listInquiryPipelinesTool = defineInquiryTool({
  name: 'list_inquiry_pipelines',
  title: 'List inquiry pipelines',
  description:
    "List the workspace's Inquiries pipelines with their stages (id, name, outcome, terminal, default) and the external status each stage shows the requester, plus every external status. Use the ids with list_inquiries and update_inquiry. Ticket pipelines are list_ticket_pipelines.",
  operation: 'read',
  httpMethod: 'get',
  httpPath: `${PATH}/pipelines`,
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  run: async (reqContext) => {
    const data = envelopeData(await reqContext.client.get(`${PATH}/pipelines`));
    const pipelines = records(data['pipelines']).map((pipeline) => ({
      id: readString(pipeline['id']),
      name: readString(pipeline['name']) ?? '',
      is_default: pipeline['is_default'] === true,
      stages: records(pipeline['stages']).map((stage) => ({
        id: readString(stage['id']),
        name: readString(stage['name']) ?? '',
        internal_value: readString(stage['internal_value']) ?? null,
        outcome: readString(stage['outcome']) ?? 'open',
        is_default: stage['is_default'] === true,
        is_terminal: stage['is_terminal'] === true,
        external_status: readString(readRecord(stage['external_status'])?.['name']) ?? null,
        external_status_id: stage['external_status_id'] ?? null,
      })),
    }));
    const externalStatuses = records(data['external_statuses']).map((status) => ({
      id: readString(status['id']),
      name: readString(status['name']) ?? '',
      kind: readString(status['kind']) ?? 'open',
    }));
    const lines = pipelines.flatMap((pipeline) => [
      `${pipeline.name}${pipeline.is_default ? ' (default)' : ''}:`,
      ...pipeline.stages.map(
        (stage) =>
          `- ${stage.name} · ${stage.outcome}${stage.is_terminal ? ', terminal' : ''} · requester sees ${
            stage.external_status ?? '?'
          } · id ${stage.id}`,
      ),
    ]);
    return result(
      { pipelines, external_statuses: externalStatuses },
      lines.length ? lines : ['No pipelines.'],
    );
  },
});

export const listFeatureRequestsTool = defineInquiryTool({
  name: 'list_feature_requests',
  title: 'List feature requests',
  description:
    "List the workspace's feature requests that inquiries can be linked to: id, title, status, upvotes and how many inquiries are linked. Link one to an inquiry with link_inquiry_feature_request.",
  operation: 'read',
  httpMethod: 'get',
  httpPath: FEATURE_REQUESTS_PATH,
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  run: async (reqContext) => {
    const items = records(envelopeData(await reqContext.client.get(FEATURE_REQUESTS_PATH))['items']).map(
      featureRequest,
    );
    return result(
      { feature_requests: items },
      items.length ?
        [
          `${items.length} feature request(s):`,
          ...items.map(
            (item) =>
              `- "${clip(item['title'])}" · ${item['status']} · ${
                item['linked_inquiries']
              } inquiry link(s) · id ${item['id']}`,
          ),
        ]
      : ['No feature requests.'],
    );
  },
});

export const listInquiryKnowledgeTool = defineInquiryTool({
  name: 'list_inquiry_knowledge',
  title: 'List inquiry knowledge',
  description:
    'List the knowledge the Inquiries AI answers customers from (pages, sites and documents for the customers audience): title, source, status, size and the last error. Needs the Inquiries settings permission.',
  operation: 'read',
  httpMethod: 'get',
  httpPath: KNOWLEDGE_PATH,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Items to return (default 50).' },
      offset: { type: 'integer', minimum: 0, maximum: 100000, description: 'Items to skip (default 0).' },
    },
  },
  run: async (reqContext, args) => {
    const offset = args?.['offset'];
    const data = envelopeData(
      await reqContext.client.get(KNOWLEDGE_PATH, {
        query: {
          limit: clampInt(args?.['limit'], 50, 200),
          offset: typeof offset === 'number' && Number.isInteger(offset) && offset > 0 ? offset : 0,
        },
      }),
    );
    const items = records(data['items']).map((item) => ({
      id: readString(item['id']),
      title: readString(item['title']) ?? '',
      source_kind: item['source_kind'] ?? null,
      source_url: item['source_url'] ?? null,
      status: item['status'] ?? null,
      chunk_count: item['chunk_count'] ?? 0,
      last_error: item['last_error'] ?? null,
      updated_at: item['updated_at'] ?? null,
    }));
    const total = Number(data['total'] ?? items.length);
    return result(
      { items, total },
      items.length ?
        [
          `${total} knowledge item(s):`,
          ...items.map(
            (item) =>
              `- "${clip(item.title)}" · ${item.source_kind ?? '?'} · ${item.status ?? '?'}${
                item.last_error ? ` · error: ${clip(item.last_error, 60)}` : ''
              } · id ${item.id}`,
          ),
        ]
      : ['No knowledge yet.'],
    );
  },
});

// ---------------------------------------------------------------- writes

// A public reply is sent only with the confirmation token its preview returned. The token carries a
// fresh client_message_id and a digest binding it to that inquiry and text, so a confirmed call sends
// exactly what was previewed, a retry with the same token is the same message (the API answers
// duplicate: true), and the same text sent again later gets a new preview, token and id.
const CONFIRMATION_TOKEN = /^iqr_([0-9a-f]{32})_([0-9a-f]{32})$/;

// Files are bound by name and content hash; a reply without files keeps the original digest.
const filesFingerprint = (files: UploadAttachment[]): string[][] =>
  files.map(({ fileName, bytes }) => [fileName, createHash('sha256').update(bytes).digest('hex')]);

const replyDigest = (
  inquiryId: string,
  body: string,
  messageHex: string,
  files: UploadAttachment[],
): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        'mcp-inquiry-reply',
        inquiryId,
        'public',
        body,
        messageHex,
        ...(files.length ? [filesFingerprint(files)] : []),
      ]),
    )
    .digest('hex')
    .slice(0, 32);

const confirmationToken = (
  inquiryId: string,
  body: string,
  files: UploadAttachment[],
): { token: string; messageId: string } => {
  const messageId = randomUUID();
  const hex = messageId.replace(/-/g, '');
  return { token: `iqr_${hex}_${replyDigest(inquiryId, body, hex, files)}`, messageId };
};

// The client_message_id a token was issued for, or undefined when it was not issued for this text
// and these files.
const confirmedMessageId = (
  token: string,
  inquiryId: string,
  body: string,
  files: UploadAttachment[],
): string | undefined => {
  const [, hex, digest] = CONFIRMATION_TOKEN.exec(token) ?? [];
  if (!hex || digest !== replyDigest(inquiryId, body, hex, files)) return undefined;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export const replyInquiryTool = defineInquiryTool({
  name: 'reply_inquiry',
  title: 'Reply to an inquiry',
  description:
    'Add a message to an inquiry, by its UUID or display id (INQ-42). visibility public (the default) sends it to the requester as the workspace (in the widget, by e-mail or on the channel it came from) and cannot be unsent: a call without confirm only returns a preview with the recipient and a confirmation_token. Show the preview to the user and, only after they approve that exact text and files, call again with the same inquiry_id, body and attachments, confirm: true and the confirmation_token. Retrying with the same token never sends twice (the result says duplicate: true); to send the same text again later, preview again. visibility internal adds an internal note that never leaves the workspace and needs no preview; pass client_message_id to make its retry safe. To include files (on a reply or a note), pass their original base64 bytes in attachments; files on a note stay internal.',
  operation: 'write',
  httpMethod: 'post',
  httpPath: `${PATH}/{inquiry_id}/messages`,
  idempotent: true,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['inquiry_id'],
    anyOf: [{ required: ['body'] }, { required: ['attachments'] }],
    properties: {
      inquiry_id: INQUIRY_ID_SCHEMA,
      body: {
        type: 'string',
        minLength: 1,
        maxLength: BODY_MAX_LENGTH,
        description: 'The message text. Optional when there are attachments.',
      },
      attachments: UPLOAD_ATTACHMENTS_SCHEMA,
      visibility: {
        type: 'string',
        enum: [...VISIBILITIES],
        description: 'public: to the requester; internal: a note for the team only. Default public.',
      },
      confirm: {
        type: 'boolean',
        description:
          'true sends a previewed public reply; needs confirmation_token. Not used for internal notes.',
      },
      confirmation_token: {
        type: 'string',
        pattern: CONFIRMATION_TOKEN.source,
        description: "The preview's confirmation_token for this inquiry, exact body and files.",
      },
      client_message_id: {
        type: 'string',
        pattern: UUID.source,
        description:
          'Internal notes only: a UUID you choose, so a retry with the same value adds the note once. Defaults to a new one per call.',
      },
    },
  },
  run: async (reqContext, args) => {
    const body = readString(args?.['body']) ?? '';
    const files = readUploadAttachments(args?.['attachments']);
    if (typeof files === 'string') return asErrorResult(files);
    if (body.length > BODY_MAX_LENGTH || (!body && !files.length)) {
      return asErrorResult(`Pass a \`body\` of 1 to ${BODY_MAX_LENGTH} characters, attachments, or both.`);
    }
    const fileList = files.map(({ fileName, mimeType, bytes }) => ({
      file_name: fileName,
      content_type: mimeType,
      size: bytes.length,
    }));
    const visibility =
      args?.['visibility'] === undefined ? 'public' : pickEnum(args['visibility'], VISIBILITIES);
    if (!visibility) return asErrorResult('`visibility` must be public or internal.');
    const clientMessageId = readString(args?.['client_message_id']);
    if (clientMessageId && (visibility === 'public' || !UUID.test(clientMessageId))) {
      return asErrorResult(
        '`client_message_id` is for internal notes and must be a UUID; a public reply uses its confirmation_token.',
      );
    }
    const token = readString(args?.['confirmation_token']);
    if (visibility === 'public' && args?.['confirm'] === true && !token) {
      return asErrorResult('Nothing was sent: confirm: true needs the confirmation_token from the preview.');
    }
    const id = await resolveInquiryId(reqContext, args);
    if (typeof id !== 'string') return id;
    let messageId = clientMessageId ?? randomUUID();
    if (visibility === 'public') {
      if (args?.['confirm'] !== true) {
        const inquiry = inquiryDetail(envelopeData(await reqContext.client.get(inquiryPath(id))));
        const requester = readRecord(inquiry['requester']) ?? {};
        const recipient = readString(requester['email']) ?? readString(requester['name']) ?? 'the requester';
        const preview = confirmationToken(id, body, files);
        return result(
          {
            ok: true,
            status: 'preview',
            sent: false,
            inquiry_id: id,
            recipient,
            body,
            ...(fileList.length ? { attachments: fileList } : undefined),
            confirmation_token: preview.token,
          },
          [
            `Preview only; nothing was sent. Reply to ${labelOf(inquiry)} for ${recipient}:`,
            ...(body ? [body] : []),
            ...(fileList.length ?
              [`Attachments: ${fileList.map((file) => file.file_name).join(', ')}.`]
            : []),
            'Show this to the user. Only after they approve this exact text and files, call again with the same body and attachments, confirm: true and this confirmation_token.',
          ],
        );
      }
      const confirmed = confirmedMessageId(token ?? '', id, body, files);
      if (!confirmed) {
        return asErrorResult(
          'Nothing was sent: the confirmation_token was not issued for this inquiry, text and files. Preview the reply again and ask the user to approve it.',
        );
      }
      messageId = confirmed;
    }
    let requestBody: FormData | JsonRecord = { body, visibility, client_message_id: messageId };
    if (files.length) {
      const form = new FormData();
      form.append('body', body);
      form.append('visibility', visibility);
      form.append('client_message_id', messageId);
      for (const { fileName, bytes, mimeType } of files) {
        form.append('files', new Blob([bytes], { type: mimeType }), fileName);
      }
      requestBody = form;
    }
    const item = envelopeData(
      await reqContext.client.post(`${inquiryPath(id)}/messages`, { body: requestBody, maxRetries: 0 }),
    );
    const duplicate = item['duplicate'] === true;
    return result(
      {
        ok: true,
        status: 'sent',
        sent: true,
        duplicate,
        client_message_id: messageId,
        item: timelineItem(item),
      },
      [
        duplicate ? 'Already sent with this id; nothing was sent again.'
        : visibility === 'internal' ? 'Added the internal note.'
        : 'Sent the reply to the requester.',
      ],
    );
  },
});

export const updateInquiryTool = defineInquiryTool({
  name: 'update_inquiry',
  title: 'Update an inquiry',
  description:
    'Change an inquiry\'s stage (stage_id from list_inquiry_pipelines; the requester then sees that stage\'s external status), the external status the requester sees (external_status_id from list_inquiry_pipelines, kept until the next stage move, or "stage" to follow the stage again), assignee ("me", a user id, an e-mail address or "unassigned"; list_inquiry_agents lists who can be assigned), priority (or "none"), title, custom field values (by custom field id) or whether it is closed for the requester. Only the fields passed change.',
  operation: 'write',
  httpMethod: 'patch',
  httpPath: `${PATH}/{inquiry_id}`,
  idempotent: true,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['inquiry_id'],
    properties: {
      inquiry_id: INQUIRY_ID_SCHEMA,
      stage_id: UUID_SCHEMA('A stage id from list_inquiry_pipelines.'),
      external_status_id: {
        type: 'string',
        pattern: EXTERNAL_STATUS_ID.source,
        description:
          'An external status id from list_inquiry_pipelines: what the requester sees until the next stage move. "stage" follows the stage again. Applied after stage_id when both are passed.',
      },
      assignee: ASSIGNEE_SCHEMA(
        '"me", a workspace user id or an e-mail address (list_inquiry_agents lists who), or "unassigned".',
      ),
      priority: { type: 'string', enum: [...PRIORITIES, 'none'] },
      title: { type: 'string', minLength: 1, maxLength: TITLE_MAX_LENGTH },
      custom_fields: {
        type: 'object',
        additionalProperties: true,
        description: 'Custom field id to value.',
      },
      closed_for_requester: {
        type: 'boolean',
        description: 'true closes the conversation for the requester; false reopens it.',
      },
    },
  },
  run: async (reqContext, args) => {
    const body: JsonRecord = {};
    const stageId = readString(args?.['stage_id']);
    if (stageId) body['stage_id'] = stageId;
    const externalStatusId = readString(args?.['external_status_id']);
    if (externalStatusId) {
      body['external_status_id'] = externalStatusId.toLowerCase() === 'stage' ? null : externalStatusId;
    }
    const title = readString(args?.['title']);
    if (args?.['title'] !== undefined) {
      if (!title || title.length > TITLE_MAX_LENGTH) {
        return asErrorResult(`\`title\` must be 1 to ${TITLE_MAX_LENGTH} characters.`);
      }
      body['title'] = title;
    }
    if (args?.['priority'] !== undefined) {
      const priority = pickEnum(args['priority'], [...PRIORITIES, 'none'] as const);
      if (!priority) return asErrorResult(`\`priority\` must be one of ${PRIORITIES.join(', ')} or none.`);
      body['priority'] = priority === 'none' ? null : priority;
    }
    const customFields = readRecord(args?.['custom_fields']);
    if (customFields && Object.keys(customFields).length) body['custom_fields'] = customFields;
    if (typeof args?.['closed_for_requester'] === 'boolean') {
      body['closed_for_requester'] = args['closed_for_requester'];
    }
    const assignee = readAssignee(args);
    if (isToolResult(assignee)) return assignee;
    if (!Object.keys(body).length && assignee === undefined) {
      return asErrorResult(
        'Pass at least one of stage_id, external_status_id, assignee, priority, title, custom_fields or closed_for_requester.',
      );
    }
    const id = await resolveInquiryId(reqContext, args);
    if (typeof id !== 'string') return id;
    if (assignee !== undefined) {
      const userId = await resolveAssignee(reqContext, assignee);
      if (isToolResult(userId)) return userId;
      body['assignee_user_id'] = userId;
    }
    const inquiry = inquiryDetail(envelopeData(await reqContext.client.patch(inquiryPath(id), { body })));
    const stage = readRecord(inquiry['stage']);
    const status = readRecord(inquiry['external_status']);
    return result({ ok: true, inquiry }, [
      `Updated ${labelOf(inquiry)}: stage ${stage?.['name'] ?? '?'}, requester sees ${
        status?.['name'] ?? '?'
      }, ${inquiry['assignee'] ? `assigned to ${userName(readRecord(inquiry['assignee']))}` : 'unassigned'}${
        inquiry['closed_for_requester'] ? ', closed for the requester' : ''
      }.`,
    ]);
  },
});

export const createTicketFromInquiryTool = defineInquiryTool({
  name: 'create_ticket_from_inquiry',
  title: 'Create a ticket from an inquiry',
  description:
    'Open a Flow ticket for follow-up work on an inquiry, prefilled with its title and a summary of the conversation and linked to it (internal notes only with include_notes). The requester sees nothing of it. Optional pipeline_id and stage_key (a ticket stage internal value) come from list_ticket_pipelines. Link an existing ticket instead with create_association (object inquiries). Not idempotent: each call opens another ticket, so after an error check the tickets linked to the inquiry with list_associations before calling again.',
  operation: 'write',
  httpMethod: 'post',
  httpPath: `${PATH}/{inquiry_id}/tickets`,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['inquiry_id'],
    properties: {
      inquiry_id: INQUIRY_ID_SCHEMA,
      pipeline_id: {
        type: 'string',
        maxLength: 64,
        description: 'A ticket pipeline id from list_ticket_pipelines.',
      },
      stage_key: {
        type: 'string',
        maxLength: 100,
        description: 'A ticket stage internal value from list_ticket_pipelines (not a stage id).',
      },
      title: {
        type: 'string',
        minLength: 1,
        maxLength: TITLE_MAX_LENGTH,
        description: 'Default: the inquiry title.',
      },
      include_notes: { type: 'boolean', description: 'Copy internal notes into the ticket (default false).' },
    },
  },
  run: async (reqContext, args) => {
    const id = await resolveInquiryId(reqContext, args);
    if (typeof id !== 'string') return id;
    const body: JsonRecord = { include_notes: args?.['include_notes'] === true };
    for (const key of ['pipeline_id', 'stage_key', 'title'] as const) {
      const value = readString(args?.[key]);
      if (value) body[key] = value;
    }
    const data = envelopeData(
      await reqContext.client.post(`${inquiryPath(id)}/tickets`, { body, maxRetries: 0 }),
    );
    return result(
      {
        ok: true,
        inquiry_id: id,
        ticket_id: data['ticket_id'] ?? null,
        association_id: data['association_id'] ?? null,
      },
      [`Created ticket ${data['ticket_id'] ?? '?'} and linked it to the inquiry.`],
    );
  },
});

export const linkInquiryFeatureRequestTool = defineInquiryTool({
  name: 'link_inquiry_feature_request',
  title: 'Link a feature request to an inquiry',
  description:
    'Link a feature request (id from list_feature_requests) to an inquiry, or unlink it with action unlink. Returns the feature requests the inquiry is linked to afterwards.',
  operation: 'write',
  httpMethod: 'post',
  httpPath: `${PATH}/{inquiry_id}/feature-requests/{feedback_id}`,
  idempotent: true,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['inquiry_id', 'feature_request_id'],
    properties: {
      inquiry_id: INQUIRY_ID_SCHEMA,
      feature_request_id: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: 'From list_feature_requests.',
      },
      action: { type: 'string', enum: ['link', 'unlink'], description: 'Default link.' },
    },
  },
  run: async (reqContext, args) => {
    const featureRequestId = readString(args?.['feature_request_id']);
    if (!featureRequestId) return asErrorResult('`feature_request_id` is required.');
    const action =
      args?.['action'] === undefined ? 'link' : pickEnum(args['action'], ['link', 'unlink'] as const);
    if (!action) return asErrorResult('`action` must be link or unlink.');
    const id = await resolveInquiryId(reqContext, args);
    if (typeof id !== 'string') return id;
    const path = `${inquiryPath(id)}/feature-requests/${encodeURIComponent(featureRequestId)}`;
    const data = envelopeData(
      action === 'link' ? await reqContext.client.post(path) : await reqContext.client.delete(path),
    );
    const linked = records(data['items']).map(featureRequest);
    return result({ ok: true, action, linked_feature_requests: linked }, [
      `${action === 'link' ? 'Linked' : 'Unlinked'} the feature request; the inquiry now has ${
        linked.length
      } linked.`,
    ]);
  },
});

export const updateFeatureRequestTool = defineInquiryTool({
  name: 'update_feature_request',
  title: 'Update a feature request',
  description:
    'Rename a feature request or move it to another status (new, under_review, public, roadmap, completed, archived). Needs edit access to all inquiries.',
  operation: 'write',
  httpMethod: 'patch',
  httpPath: `${FEATURE_REQUESTS_PATH}/{feedback_id}`,
  idempotent: true,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['feature_request_id'],
    properties: {
      feature_request_id: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: 'From list_feature_requests.',
      },
      title: { type: 'string', minLength: 1, maxLength: TITLE_MAX_LENGTH },
      status: { type: 'string', enum: [...FEATURE_REQUEST_STATUSES] },
    },
  },
  run: async (reqContext, args) => {
    const featureRequestId = readString(args?.['feature_request_id']);
    if (!featureRequestId) return asErrorResult('`feature_request_id` is required.');
    const body: JsonRecord = {};
    const title = readString(args?.['title']);
    if (title) body['title'] = title;
    if (args?.['status'] !== undefined) {
      const status = pickEnum(args['status'], FEATURE_REQUEST_STATUSES);
      if (!status) return asErrorResult(`\`status\` must be one of ${FEATURE_REQUEST_STATUSES.join(', ')}.`);
      body['status'] = status;
    }
    if (!Object.keys(body).length) return asErrorResult('Pass title or status.');
    const item = featureRequest(
      envelopeData(
        await reqContext.client.patch(`${FEATURE_REQUESTS_PATH}/${encodeURIComponent(featureRequestId)}`, {
          body,
        }),
      ),
    );
    return result({ ok: true, feature_request: item }, [`Updated "${item['title']}" (${item['status']}).`]);
  },
});

const KNOWLEDGE_FILE_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
};

const readKnowledgeFile = (value: unknown): { fileName: string; bytes: Buffer } | string => {
  const file = readRecord(value);
  const fileName = readString(file?.['file_name']);
  if (!fileName || fileName.length > 255 || /[\p{Cc}/\\]/u.test(fileName)) {
    return '`file.file_name` must be a file name without a path.';
  }
  const encoded = readString(file?.['content_base64']);
  if (!encoded || encoded.length > KNOWLEDGE_FILE_MAX_BASE64) {
    return 'Pass the original file bytes as base64 (8 MiB at most) in `file.content_base64`.';
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.toString('base64') !== encoded) {
    return `"${fileName}" must contain valid base64 file data.`;
  }
  return { fileName, bytes };
};

export const addInquiryKnowledgeTool = defineInquiryTool({
  name: 'add_inquiry_knowledge',
  title: 'Add inquiry knowledge',
  description:
    "Add knowledge the Inquiries AI answers customers from: one public page (url), a site's pages under site_url (its sitemap or links, at most 200, optionally only under path_prefix), or a PDF, DOCX, Markdown or text document passed as base64 in file (only its text is kept). Pass exactly one of url, site_url or file. Pages are read in the background; list_inquiry_knowledge shows their status. Needs the Inquiries settings permission. Never send model keys.",
  operation: 'write',
  httpMethod: 'post',
  httpPath: KNOWLEDGE_PATH,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      url: { type: 'string', maxLength: 2048, description: 'One public https page.' },
      site_url: { type: 'string', maxLength: 2048, description: 'A site whose pages to read.' },
      path_prefix: {
        type: 'string',
        maxLength: 300,
        description: 'With site_url: only pages under this path.',
      },
      title: { type: 'string', maxLength: 300, description: 'Optional title.' },
      file: {
        type: 'object',
        additionalProperties: false,
        required: ['file_name', 'content_base64'],
        description: 'A document to upload instead of a URL.',
        properties: {
          file_name: { type: 'string', minLength: 1, maxLength: 255 },
          content_base64: {
            type: 'string',
            minLength: 1,
            maxLength: KNOWLEDGE_FILE_MAX_BASE64,
            description:
              'Original file bytes as base64 without a data URL prefix (8 MiB at most). A local path or chat attachment name alone cannot supply the bytes.',
          },
        },
      },
    },
  },
  run: async (reqContext, args) => {
    const url = readString(args?.['url']);
    const siteUrl = readString(args?.['site_url']);
    const title = readString(args?.['title']);
    const sources = [url, siteUrl, args?.['file']].filter((value) => value !== undefined);
    if (sources.length !== 1) return asErrorResult('Pass exactly one of url, site_url or file.');
    let data: JsonRecord;
    if (args?.['file'] !== undefined) {
      const file = readKnowledgeFile(args['file']);
      if (typeof file === 'string') return asErrorResult(file);
      const form = new FormData();
      const extension = file.fileName.split('.').pop()?.toLowerCase() ?? '';
      const type = KNOWLEDGE_FILE_TYPES[extension] ?? 'application/octet-stream';
      form.append('file', new Blob([file.bytes], { type }), file.fileName);
      if (title) form.append('title', title);
      data = envelopeData(
        await reqContext.client.post(`${KNOWLEDGE_PATH}/file`, { body: form, maxRetries: 0 }),
      );
    } else {
      const body: JsonRecord = url ? { url } : { site_url: siteUrl };
      const pathPrefix = readString(args?.['path_prefix']);
      if (siteUrl && pathPrefix) body['path_prefix'] = pathPrefix;
      if (title) body['title'] = title;
      data = envelopeData(await reqContext.client.post(KNOWLEDGE_PATH, { body, maxRetries: 0 }));
    }
    const items = records(data['items']).map((item) => ({
      id: readString(item['id']),
      title: readString(item['title']) ?? '',
      status: item['status'] ?? null,
    }));
    return result({ ok: true, items, queued: data['queued'] ?? 0 }, [
      `Added ${items.length} knowledge item(s); ${data['queued'] ?? 0} queued for reading.`,
    ]);
  },
});

// ---------------------------------------------------------------- Messages status

// A stage or external status passed by id, internal value or name (any case). Several pipelines
// can share a name: the default pipeline wins, otherwise the match must be unique.
const STATUS_LOOKUP_MAX = 40;
const pickByName = (
  options: JsonRecord[],
  value: string,
  keys: string[],
  defaultPipelineId?: string,
): JsonRecord | JsonRecord[] | undefined => {
  const wanted = value.trim().toLowerCase();
  const byId = options.find((option) => readString(option['id'])?.toLowerCase() === wanted);
  if (byId) return byId;
  const matches = options.filter((option) =>
    keys.some((key) => readString(option[key])?.trim().toLowerCase() === wanted),
  );
  const inDefault = matches.filter((option) => option['pipeline_id'] === defaultPipelineId);
  if (inDefault.length === 1) return inDefault[0];
  if (matches.length === 1) return matches[0];
  return matches.length ? matches : undefined;
};

const describeStatuses = (catalog: JsonRecord): string => {
  const pipelines = new Map(
    records(catalog['pipelines']).map((pipeline) => [pipeline['id'], readString(pipeline['name']) ?? '']),
  );
  const stages = records(catalog['stages'])
    .slice(0, STATUS_LOOKUP_MAX)
    .map(
      (stage) =>
        `${stage['name']} (${stage['internal_value']}${
          pipelines.size > 1 ? `, ${pipelines.get(stage['pipeline_id']) ?? 'pipeline'}` : ''
        }) ${stage['id']}`,
    );
  const statuses = records(catalog['external_statuses'])
    .slice(0, STATUS_LOOKUP_MAX)
    .map((status) => `${status['name']} (${status['kind']}) ${status['id']}`);
  return `Stages: ${stages.join('; ') || 'none'}. External statuses: ${statuses.join('; ') || 'none'}.`;
};

export const updateWorkspaceMessageThreadTool = defineInquiryTool({
  resource: 'workspace_messages',
  name: 'update_workspace_message_thread',
  title: 'Update a workspace message thread',
  description:
    "Move a shared workspace inbox thread (Gmail, Outlook, SMS, LINE or WhatsApp, in Messages) to another internal status (stage), set the external status the customer is shown, or change its assignee. Threads use the same pipelines, stages and external statuses as inquiries; get_workspace_message_thread and list_workspace_messages show each thread's current stage and external_status. Pass stage and external_status by name, internal value or id; an unknown one returns this workspace's stages and external statuses. A stage move resets the external status to the stage's; an external_status set is kept until the next stage move, and \"stage\" follows the stage again. Only the fields passed change. For inquiries (INQ-n) use update_inquiry instead.",
  operation: 'write',
  httpMethod: 'patch',
  httpPath: `${INBOX_PATH}/items/message/{thread_id}`,
  idempotent: true,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['thread_id'],
    properties: {
      thread_id: UUID_SCHEMA('The workspace message thread id, from list_workspace_messages.'),
      stage: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description: 'The internal status: a stage name (such as "In progress"), internal value or id.',
      },
      external_status: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description:
          'What the customer is shown: an external status name (such as "Waiting for you") or id, or "stage" to follow the stage again.',
      },
      assignee: ASSIGNEE_SCHEMA(
        '"me", a workspace user id or an e-mail address (list_inquiry_agents lists who), or "unassigned".',
      ),
    },
  },
  run: async (reqContext, args) => {
    const threadId = readString(args?.['thread_id']);
    if (!threadId || !UUID.test(threadId)) return asErrorResult('`thread_id` must be a thread id (UUID).');
    const stageRef = readString(args?.['stage']);
    const externalRef = readString(args?.['external_status']);
    const assignee = readAssignee(args);
    if (isToolResult(assignee)) return assignee;
    if (!stageRef && !externalRef && assignee === undefined) {
      return asErrorResult('Pass at least one of stage, external_status or assignee.');
    }

    const body: JsonRecord = {};
    const followStage = externalRef?.toLowerCase() === 'stage';
    const needsCatalog =
      (stageRef && !UUID.test(stageRef)) || (externalRef && !followStage && !UUID.test(externalRef));
    if (needsCatalog) {
      const catalog = envelopeData(
        await reqContext.client.get(INBOX_PATH, { query: { kind: 'message', page_size: 1 } }),
      );
      const defaultPipelineId = readString(catalog['default_pipeline_id']);
      for (const [ref, key, options, names] of [
        [stageRef, 'stage_id', records(catalog['stages']), ['name', 'name_en', 'name_ja', 'internal_value']],
        [
          followStage ? undefined : externalRef,
          'external_status_id',
          records(catalog['external_statuses']),
          ['name', 'name_en', 'name_ja'],
        ],
      ] as const) {
        if (!ref || UUID.test(ref)) continue;
        const match = pickByName(options, ref, [...names], defaultPipelineId);
        const label = key === 'stage_id' ? 'stage' : 'external status';
        if (!match || Array.isArray(match)) {
          return asErrorResult(
            `Nothing was changed: ${
              match ? 'more than one' : 'no'
            } ${label} matches "${ref}". ${describeStatuses(catalog)}`,
          );
        }
        body[key] = match['id'];
      }
    }
    if (stageRef && UUID.test(stageRef)) body['stage_id'] = stageRef;
    if (externalRef && UUID.test(externalRef)) body['external_status_id'] = externalRef;
    if (followStage) body['external_status_id'] = null;
    if (assignee !== undefined) {
      const userId = await resolveAssignee(reqContext, assignee);
      if (isToolResult(userId)) return userId;
      body['assignee_id'] = userId;
    }

    const row = envelopeData(
      await reqContext.client.patch(`${INBOX_PATH}/items/message/${encodeURIComponent(threadId)}`, { body }),
    );
    const status = readRecord(row['status']);
    const external = readRecord(row['external_status']);
    const owner = readRecord(row['assignee']);
    return result({ ok: true, thread: row }, [
      `Updated "${clip(row['title'] || 'thread')}": status ${
        status?.['name'] || status?.['value'] || '?'
      }, customer sees ${external?.['name'] ?? '?'}${row['closed'] ? ' (closed)' : ''}, ${
        owner ? `assigned to ${owner['name'] ?? `user ${owner['id']}`}` : 'unassigned'
      }.`,
    ]);
  },
});

export const inquiryTools: McpTool[] = [
  listInquiriesTool,
  getInquiryTool,
  readInquiryAttachmentTool,
  listInquiryAgentsTool,
  replyInquiryTool,
  updateInquiryTool,
  listInquiryPipelinesTool,
  createTicketFromInquiryTool,
  linkInquiryFeatureRequestTool,
  listFeatureRequestsTool,
  updateFeatureRequestTool,
  listInquiryKnowledgeTool,
  addInquiryKnowledgeTool,
];

export const INQUIRY_TOOL_NAMES = inquiryTools.map(({ tool }) => tool.name);
