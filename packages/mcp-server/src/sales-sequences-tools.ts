// Hand-written MCP tools for Sales Sequences (multi-tenant outreach sequences, review queue,
// enrollment controls, and suppression). Calls raw /api/v2/sanka-ai/apps/sales-engagement/*
// routes so they survive Stainless regeneration.
import { readRecord, readString } from './tool-factories';
import { requireAuthentication } from './tool-auth';
import { asErrorResult, McpTool, ToolCallResult } from './types';

const BASE_PATH = '/api/v2/sanka-ai/apps/sales-engagement';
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
  openWorldHint: false,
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

export const listSalesSequencesTool: McpTool = {
  metadata: {
    resource: 'sales_sequences',
    operation: 'read',
    tags: ['sales', 'sequences', 'outreach'],
    httpMethod: 'get',
    httpPath: `${BASE_PATH}/sequences`,
    operationId: 'sales_sequences.list',
  },
  tool: {
    name: 'list_sales_sequences',
    title: 'List sales outreach sequences',
    description:
      'List active sales outreach sequences in the current workspace with step counts and enrollment stats.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List sales outreach sequences', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext }) => {
    const authError = requireAuthentication({ reqContext, toolTitle: 'List sales outreach sequences' });
    if (authError) return authError;
    const response = await reqContext.client.get(`${BASE_PATH}/sequences`);
    const items = unwrapEnvelope(response);
    const list = Array.isArray(items) ? items : [];
    return okResult({ sequences: list }, `Found ${list.length} active sales sequence(s).`);
  },
};

export const getSalesSequenceTool: McpTool = {
  metadata: {
    resource: 'sales_sequences',
    operation: 'read',
    tags: ['sales', 'sequences', 'outreach'],
    httpMethod: 'get',
    httpPath: `${BASE_PATH}/sequences/{sequence_id}`,
    operationId: 'sales_sequences.get',
  },
  tool: {
    name: 'get_sales_sequence',
    title: 'Get a sales outreach sequence',
    description: 'Read one sales outreach sequence including its steps, AI prompts, and send window.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sequence_id'],
      properties: {
        sequence_id: { type: 'string', description: 'UUID of the sales sequence.' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Get a sales outreach sequence', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({ reqContext, toolTitle: 'Get a sales outreach sequence' });
    if (authError) return authError;
    const sequenceId = readString(args?.['sequence_id']);
    if (!sequenceId || !UUID_PATTERN.test(sequenceId)) {
      return asErrorResult('sequence_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${BASE_PATH}/sequences/${sequenceId}`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Loaded sales sequence "${readString(data['name']) ?? sequenceId}".`);
  },
};

export const enrollSalesSequenceTool: McpTool = {
  metadata: {
    resource: 'sales_sequences',
    operation: 'write',
    tags: ['sales', 'sequences', 'outreach'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/sequences/{sequence_id}/enrollments`,
    operationId: 'sales_sequences.enroll',
  },
  tool: {
    name: 'enroll_sales_sequence',
    title: 'Enroll contacts in a sales sequence',
    description:
      'Enroll one or more CRM contacts into a sales outreach sequence using the current user Gmail sender.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sequence_id', 'contact_ids'],
      properties: {
        sequence_id: { type: 'string', description: 'UUID of the target sales sequence.' },
        contact_ids: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: { type: 'string' },
          description: 'Contact record UUIDs to enroll.',
        },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Enroll contacts in a sales sequence', ...WRITE_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Enroll contacts in a sales sequence',
    });
    if (authError) return authError;
    const sequenceId = readString(args?.['sequence_id']);
    const rawIds = Array.isArray(args?.['contact_ids']) ? args['contact_ids'] : [];
    const contactIds = rawIds.map((id) => readString(id)).filter((id): id is string => Boolean(id));
    if (!sequenceId || !UUID_PATTERN.test(sequenceId)) {
      return asErrorResult('sequence_id must be a valid UUID.');
    }
    if (!contactIds.length || contactIds.some((id) => !UUID_PATTERN.test(id))) {
      return asErrorResult('contact_ids must contain at least one valid contact UUID.');
    }
    const response = await reqContext.client.post(`${BASE_PATH}/sequences/${sequenceId}/enrollments`, {
      body: { contact_ids: contactIds },
      maxRetries: 0,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Processed enrollment for ${contactIds.length} contact(s).`);
  },
};

export const listSalesSequenceEnrollmentsTool: McpTool = {
  metadata: {
    resource: 'sales_sequences',
    operation: 'read',
    tags: ['sales', 'sequences', 'outreach'],
    httpMethod: 'get',
    httpPath: `${BASE_PATH}/sequences/{sequence_id}/enrollments`,
    operationId: 'sales_sequences.enrollments.list',
  },
  tool: {
    name: 'list_sales_sequence_enrollments',
    title: 'List enrollments for a sales sequence',
    description:
      'List contact enrollments for a sales outreach sequence, including status, reply classification, and next send time.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sequence_id'],
      properties: {
        sequence_id: { type: 'string', description: 'UUID of the sales sequence.' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List enrollments for a sales sequence', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List enrollments for a sales sequence',
    });
    if (authError) return authError;
    const sequenceId = readString(args?.['sequence_id']);
    if (!sequenceId || !UUID_PATTERN.test(sequenceId)) {
      return asErrorResult('sequence_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${BASE_PATH}/sequences/${sequenceId}/enrollments`);
    const items = unwrapEnvelope(response);
    const list = Array.isArray(items) ? items : [];
    return okResult({ enrollments: list }, `Found ${list.length} enrollment(s).`);
  },
};

export const changeSalesSequenceEnrollmentTool: McpTool = {
  metadata: {
    resource: 'sales_sequences',
    operation: 'write',
    tags: ['sales', 'sequences', 'outreach'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/sequence-enrollments/{enrollment_id}/{action}`,
    operationId: 'sales_sequences.enrollments.change',
  },
  tool: {
    name: 'change_sales_sequence_enrollment',
    title: 'Pause, resume, or stop a sequence enrollment',
    description: 'Change the state of a contact sequence enrollment (pause, resume, or stop).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['enrollment_id', 'action'],
      properties: {
        enrollment_id: { type: 'string', description: 'UUID of the sequence enrollment.' },
        action: { type: 'string', enum: ['pause', 'resume', 'stop'] },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Pause, resume, or stop a sequence enrollment', ...WRITE_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Pause, resume, or stop a sequence enrollment',
    });
    if (authError) return authError;
    const enrollmentId = readString(args?.['enrollment_id']);
    const action = readString(args?.['action']);
    if (!enrollmentId || !UUID_PATTERN.test(enrollmentId)) {
      return asErrorResult('enrollment_id must be a valid UUID.');
    }
    if (!action || !['pause', 'resume', 'stop'].includes(action)) {
      return asErrorResult('action must be one of pause, resume, or stop.');
    }
    const response = await reqContext.client.post(
      `${BASE_PATH}/sequence-enrollments/${enrollmentId}/${action}`,
      { maxRetries: 0 },
    );
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Enrollment ${enrollmentId} updated via ${action}.`);
  },
};

export const listSalesSequenceReviewsTool: McpTool = {
  metadata: {
    resource: 'sales_sequences',
    operation: 'read',
    tags: ['sales', 'sequences', 'outreach', 'approvals'],
    httpMethod: 'get',
    httpPath: `${BASE_PATH}/sequence-enrollments/reviews`,
    operationId: 'sales_sequences.reviews.list',
  },
  tool: {
    name: 'list_sales_sequence_reviews',
    title: 'List outreach drafts awaiting review',
    description:
      'List sales sequence emails waiting for the current user to review and approve before sending.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'List outreach drafts awaiting review', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'List outreach drafts awaiting review',
    });
    if (authError) return authError;
    const response = await reqContext.client.get(`${BASE_PATH}/sequence-enrollments/reviews`);
    const items = unwrapEnvelope(response);
    const list = Array.isArray(items) ? items : [];
    return okResult({ reviews: list }, `Found ${list.length} email(s) awaiting review.`);
  },
};

export const getSalesSequenceDraftTool: McpTool = {
  metadata: {
    resource: 'sales_sequences',
    operation: 'read',
    tags: ['sales', 'sequences', 'outreach', 'approvals'],
    httpMethod: 'get',
    httpPath: `${BASE_PATH}/sequence-enrollments/{enrollment_id}/draft`,
    operationId: 'sales_sequences.draft.get',
  },
  tool: {
    name: 'get_sales_sequence_draft',
    title: 'Get a sequence email draft for review',
    description:
      'Load (or AI-generate) the next waiting sequence email draft for one enrollment so the sender can review or edit it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['enrollment_id'],
      properties: {
        enrollment_id: { type: 'string', description: 'UUID of the waiting enrollment.' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Get a sequence email draft for review', ...READ_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Get a sequence email draft for review',
    });
    if (authError) return authError;
    const enrollmentId = readString(args?.['enrollment_id']);
    if (!enrollmentId || !UUID_PATTERN.test(enrollmentId)) {
      return asErrorResult('enrollment_id must be a valid UUID.');
    }
    const response = await reqContext.client.get(`${BASE_PATH}/sequence-enrollments/${enrollmentId}/draft`);
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Loaded draft for enrollment ${enrollmentId}.`);
  },
};

export const sendReviewedSalesSequenceEmailTool: McpTool = {
  metadata: {
    resource: 'sales_sequences',
    operation: 'write',
    tags: ['sales', 'sequences', 'outreach', 'approvals'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/sequence-enrollments/{enrollment_id}/send`,
    operationId: 'sales_sequences.draft.send',
  },
  tool: {
    name: 'send_reviewed_sales_sequence_email',
    title: 'Approve and send a reviewed sequence email',
    description:
      'Send a waiting sequence email after human review/approval. Always confirm the exact subject and body with the user before calling.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['enrollment_id', 'step', 'body'],
      properties: {
        enrollment_id: { type: 'string', description: 'UUID of the waiting enrollment.' },
        step: { type: 'integer', minimum: 0, description: 'Zero-based step index from the draft.' },
        subject: { type: ['string', 'null'], description: 'Email subject (null to keep thread subject).' },
        body: { type: 'string', minLength: 1, description: 'Final reviewed email body.' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Approve and send a reviewed sequence email', ...WRITE_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Approve and send a reviewed sequence email',
    });
    if (authError) return authError;
    const enrollmentId = readString(args?.['enrollment_id']);
    const step = args?.['step'];
    const body = readString(args?.['body']);
    const subject = args?.['subject'] === null ? null : readString(args?.['subject']) ?? null;
    if (!enrollmentId || !UUID_PATTERN.test(enrollmentId)) {
      return asErrorResult('enrollment_id must be a valid UUID.');
    }
    if (typeof step !== 'number' || !Number.isInteger(step) || step < 0) {
      return asErrorResult('step must be a non-negative integer.');
    }
    if (!body) {
      return asErrorResult('body is required.');
    }
    const response = await reqContext.client.post(`${BASE_PATH}/sequence-enrollments/${enrollmentId}/send`, {
      body: { step, subject, body },
      maxRetries: 0,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Approved and sent step ${step + 1} for enrollment ${enrollmentId}.`);
  },
};

export const suppressSalesSequenceAddressTool: McpTool = {
  metadata: {
    resource: 'sales_sequences',
    operation: 'write',
    tags: ['sales', 'sequences', 'outreach'],
    httpMethod: 'post',
    httpPath: `${BASE_PATH}/suppressions`,
    operationId: 'sales_sequences.suppressions.add',
  },
  tool: {
    name: 'suppress_sales_sequence_address',
    title: 'Suppress an email address from outreach',
    description:
      'Add an email address to the workspace outreach suppression list and stop active enrollments for matching contacts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['email'],
      properties: {
        email: { type: 'string', description: 'Email address to suppress.' },
      },
    },
    outputSchema: OUTPUT_SCHEMA,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: { title: 'Suppress an email address from outreach', ...WRITE_ANNOTATIONS },
  },
  handler: async ({ reqContext, args }) => {
    const authError = requireAuthentication({
      reqContext,
      toolTitle: 'Suppress an email address from outreach',
    });
    if (authError) return authError;
    const email = readString(args?.['email']);
    if (!email || !email.includes('@')) {
      return asErrorResult('Provide a valid email address.');
    }
    const response = await reqContext.client.post(`${BASE_PATH}/suppressions`, {
      body: { email },
      maxRetries: 0,
    });
    const data = readRecord(unwrapEnvelope(response)) ?? {};
    return okResult(data, `Suppressed ${email} for this workspace.`);
  },
};

export const salesSequencesTools: McpTool[] = [
  listSalesSequencesTool,
  getSalesSequenceTool,
  enrollSalesSequenceTool,
  listSalesSequenceEnrollmentsTool,
  changeSalesSequenceEnrollmentTool,
  listSalesSequenceReviewsTool,
  getSalesSequenceDraftTool,
  sendReviewedSalesSequenceEmailTool,
  suppressSalesSequenceAddressTool,
];
