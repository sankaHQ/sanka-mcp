// Hand-written MCP tools for Omnichannel Messaging (WhatsApp, LINE, Messenger, Instagram):
// list channels & templates, read thread state, link thread to CRM contact, manage consent,
// and send replies with idempotency keys.
import { readRecord, readString } from './tool-factories';
import { requireAuthentication } from './tool-auth';
import { asErrorResult, McpTool, ToolCallResult } from './types';

const BASE_PATH = '/api/v2/workspace/messaging';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const OUTPUT_SCHEMA = {
  type: 'object' as const,
  additionalProperties: true,
  properties: {
    message: { type: 'string' },
  },
};

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
} as const;

const okResult = (data: Record<string, unknown>, summary: string): ToolCallResult => ({
  content: [
    { type: 'text', text: summary },
    { type: 'text', text: JSON.stringify(data, null, 2) },
  ],
  structuredContent: { ...data, message: summary },
});

const unwrapEnvelope = (response: unknown): unknown => {
  const rec = readRecord(response);
  if (rec && 'data' in rec) return rec['data'];
  return response;
};

export const listMessagingChannelsTool: McpTool = {
  metadata: {
    resource: 'messaging_channels',
    operation: 'read',
    tags: ['messaging', 'whatsapp', 'line', 'instagram', 'channels'],
    httpMethod: 'get',
    httpPath: `${BASE_PATH}/channels`,
    operationId: 'messaging_channels.list',
  },
  tool: {
    name: 'list_messaging_channels',
    title: 'List workspace messaging channels (WhatsApp, LINE, Messenger, Instagram)',
    description:
      'List connected WhatsApp, LINE, Messenger, and Instagram channels available in the current workspace.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'List workspace messaging channels (WhatsApp, LINE, Messenger, Instagram)',
      ...READ_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List workspace messaging channels',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${BASE_PATH}/channels`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const channels = Array.isArray(data['channels']) ? data['channels'] : [];
    return okResult(data, `Found ${channels.length} messaging channel(s).`);
  },
};

export const listMessagingTemplatesTool: McpTool = {
  metadata: {
    resource: 'messaging_channels',
    operation: 'read',
    tags: ['messaging', 'whatsapp', 'templates'],
    httpMethod: 'get',
    httpPath: `${BASE_PATH}/channels/{channel_id}/templates`,
    operationId: 'messaging_channels.templates.list',
  },
  tool: {
    name: 'list_messaging_templates',
    title: 'List approved messaging templates for a channel',
    description:
      'List WhatsApp Business message templates synced for a connected messaging channel (required for proactive outbound messages outside the 24-hour customer care window).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['channel_id'],
      properties: {
        channel_id: { type: 'string', description: 'UUID of the messaging channel.' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List approved messaging templates for a channel', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List approved messaging templates for a channel',
    });
    if (authError) return authError;
    const channelId = readString(args?.['channel_id']);
    if (!channelId || !UUID_PATTERN.test(channelId)) {
      return asErrorResult('channel_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${BASE_PATH}/channels/${channelId}/templates`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    const templates = Array.isArray(data['templates']) ? data['templates'] : [];
    return okResult(data, `Found ${templates.length} messaging template(s).`);
  },
};

export const getMessagingThreadStateTool: McpTool = {
  metadata: {
    resource: 'messaging_channels',
    operation: 'read',
    tags: ['messaging', 'whatsapp', 'line', 'threads'],
    httpMethod: 'get',
    httpPath: `${BASE_PATH}/threads/{thread_id}/state`,
    operationId: 'messaging_channels.threads.state',
  },
  tool: {
    name: 'get_messaging_thread_state',
    title: 'Get messaging thread state (24h window, consent, linked contact)',
    description:
      'Inspect a WhatsApp/LINE/Messenger thread state including linked CRM contact, opt-in consent status, and whether free-form reply is allowed or a template is required.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['thread_id'],
      properties: {
        thread_id: { type: 'string', description: 'UUID of the messaging thread.' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Get messaging thread state (24h window, consent, linked contact)',
      ...READ_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Get messaging thread state',
    });
    if (authError) return authError;
    const threadId = readString(args?.['thread_id']);
    if (!threadId || !UUID_PATTERN.test(threadId)) {
      return asErrorResult('thread_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${BASE_PATH}/threads/${threadId}/state`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Loaded messaging state for thread ${threadId}.`);
  },
};

export const sendMessagingThreadMessageTool: McpTool = {
  metadata: {
    resource: 'messaging_channels',
    operation: 'write',
    tags: ['messaging', 'whatsapp', 'line', 'instagram', 'reply'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/threads/{thread_id}/messages`,
    operationId: 'messaging_channels.threads.send',
  },
  tool: {
    name: 'send_messaging_thread_message',
    title: 'Send a reply to a WhatsApp/LINE/Messenger/Instagram thread',
    description:
      'Send a text or template message to an existing messaging thread (WhatsApp, LINE, Messenger, or Instagram DM). Pass idempotency_key to prevent duplicate sends on retry.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['thread_id', 'kind'],
      properties: {
        thread_id: { type: 'string' },
        kind: { type: 'string', enum: ['text', 'template'] },
        text: { type: 'string', maxLength: 4096 },
        template_id: { type: 'string' },
        variables: { type: 'object', additionalProperties: { type: 'string' } },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Send a reply to a WhatsApp/LINE/Messenger thread',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Send a reply to a messaging thread',
    });
    if (authError) return authError;
    const threadId = readString(args?.['thread_id']);
    if (!threadId || !UUID_PATTERN.test(threadId)) {
      return asErrorResult('thread_id must be a valid UUID.');
    }
    const { thread_id: _ignored, ...body } = args ?? {};
    void _ignored;
    const response = await reqContext.client.post(`${BASE_PATH}/threads/${threadId}/messages`, {
      body,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Sent messaging reply to thread ${threadId}.`);
  },
};

export const sendMessagingContactMessageTool: McpTool = {
  metadata: {
    resource: 'messaging_channels',
    operation: 'write',
    tags: ['messaging', 'whatsapp', 'line', 'instagram', 'outreach'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/contacts/{contact_id}/messages`,
    operationId: 'messaging_channels.contacts.send',
  },
  tool: {
    name: 'send_messaging_contact_message',
    title: 'Send a WhatsApp/LINE/Messenger/Instagram message to a CRM contact',
    description:
      'Send a text or template message directly to a CRM contact over a connected WhatsApp, LINE, Messenger, or Instagram channel.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['contact_id', 'channel_id', 'kind'],
      properties: {
        contact_id: { type: 'string' },
        channel_id: { type: 'string' },
        kind: { type: 'string', enum: ['text', 'template'] },
        text: { type: 'string', maxLength: 4096 },
        template_id: { type: 'string' },
        variables: { type: 'object', additionalProperties: { type: 'string' } },
        idempotency_key: { type: 'string', minLength: 8, maxLength: 160 },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Send a WhatsApp/LINE/Messenger message to a CRM contact',
      ...WRITE_ANNOTATIONS,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Send a messaging message to a CRM contact',
    });
    if (authError) return authError;
    const contactId = readString(args?.['contact_id']);
    if (!contactId || !UUID_PATTERN.test(contactId)) {
      return asErrorResult('contact_id must be a valid UUID.');
    }
    const { contact_id: _ignored, ...body } = args ?? {};
    void _ignored;
    const response = await reqContext.client.post(`${BASE_PATH}/contacts/${contactId}/messages`, {
      body,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Sent messaging message to contact ${contactId}.`);
  },
};

export const linkMessagingThreadContactTool: McpTool = {
  metadata: {
    resource: 'messaging_channels',
    operation: 'write',
    tags: ['messaging', 'whatsapp', 'crm'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/threads/{thread_id}/contact`,
    operationId: 'messaging_channels.threads.link_contact',
  },
  tool: {
    name: 'link_messaging_thread_contact',
    title: 'Link a WhatsApp/LINE/Messenger thread to a CRM contact',
    description:
      'Associate an inbound messaging thread with an existing CRM Contact record so history stays unified.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['thread_id', 'contact_id'],
      properties: {
        thread_id: { type: 'string' },
        contact_id: { type: 'string' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Link a WhatsApp/LINE/Messenger thread to a CRM contact',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Link a messaging thread to a CRM contact',
    });
    if (authError) return authError;
    const threadId = readString(args?.['thread_id']);
    const contactId = readString(args?.['contact_id']);
    if (!threadId || !UUID_PATTERN.test(threadId) || !contactId || !UUID_PATTERN.test(contactId)) {
      return asErrorResult('thread_id and contact_id must be valid UUIDs.');
    }
    const response = await reqContext.client.post(`${BASE_PATH}/threads/${threadId}/contact`, {
      body: { contact_id: contactId },
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Linked thread ${threadId} to contact ${contactId}.`);
  },
};

export const setMessagingThreadConsentTool: McpTool = {
  metadata: {
    resource: 'messaging_channels',
    operation: 'write',
    tags: ['messaging', 'whatsapp', 'consent'],
    httpMethod: 'put',
    httpPath: `${BASE_PATH}/threads/{thread_id}/consent`,
    operationId: 'messaging_channels.threads.consent',
  },
  tool: {
    name: 'set_messaging_thread_consent',
    title: 'Update messaging opt-in or opt-out consent on a thread',
    description: 'Record opted_in or opted_out messaging consent for a WhatsApp/LINE/Messenger thread.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['thread_id', 'status'],
      properties: {
        thread_id: { type: 'string' },
        status: { type: 'string', enum: ['opted_in', 'opted_out'] },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Update messaging opt-in or opt-out consent on a thread',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Update messaging consent on a thread',
    });
    if (authError) return authError;
    const threadId = readString(args?.['thread_id']);
    const status = readString(args?.['status']);
    if (!threadId || !UUID_PATTERN.test(threadId)) {
      return asErrorResult('thread_id must be a valid UUID.');
    }
    if (!status) return asErrorResult('status is required.');
    const response = await reqContext.client.put(`${BASE_PATH}/threads/${threadId}/consent`, {
      body: { status },
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Updated consent on thread ${threadId} to ${status}.`);
  },
};

export const messagingChannelTools: McpTool[] = [
  listMessagingChannelsTool,
  listMessagingTemplatesTool,
  getMessagingThreadStateTool,
  sendMessagingThreadMessageTool,
  sendMessagingContactMessageTool,
  linkMessagingThreadContactTool,
  setMessagingThreadConsentTool,
];
