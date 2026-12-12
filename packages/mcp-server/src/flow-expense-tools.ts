import { createHash, timingSafeEqual } from 'node:crypto';
import type Sanka from 'sanka-sdk';
import { OPENAI_RECEIPT_FILE_SCHEMA, resolveReceiptFileFromArgs } from './receipt-upload';
import { requireAuthentication } from './tool-auth';
import { readRecord, readString, readStringArray } from './tool-factories';
import { asErrorResult, McpTool, ToolCallResult } from './types';
import { workflowWorkspaceHeaders } from './workflow-run-tools';

type ExpenseCreateParams = Parameters<Sanka['public']['expenses']['create']>[0];

const EXPENSE_STATUSES = ['submitted', 'approved', 'reimbursed'] as const;
type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];
const LANGUAGES = ['en', 'ja'] as const;
type Language = (typeof LANGUAGES)[number];

type NormalizedExpenseDraft = {
  expected_workspace_id: string;
  description: string;
  amount: number;
  currency: string;
  payment_date?: string;
  reimburse_date?: string;
  base_currency?: number;
  status: ExpenseStatus;
  company_id?: string;
  contact_id?: string;
  attachment_file_ids: string[];
  language: Language;
};

const EXPENSE_DRAFT_PROPERTIES = {
  expected_workspace_id: {
    type: 'string',
    minLength: 1,
    pattern: '\\S',
    description: 'Internal workspace UUID returned by open_flow_workspace.',
  },
  description: {
    type: 'string',
    minLength: 1,
    maxLength: 500,
    pattern: '\\S',
    description: 'Human-readable description of the expense, such as merchant and purpose.',
  },
  amount: {
    type: 'number',
    exclusiveMinimum: 0,
    description: 'Expense amount in the receipt currency.',
  },
  currency: {
    type: 'string',
    pattern: '^[A-Za-z]{3}$',
    description: 'Three-letter ISO 4217 currency code from the receipt, such as JPY or USD.',
  },
  payment_date: {
    type: 'string',
    pattern: '^\\d{4}-\\d{2}-\\d{2}(?:[T\\s].*)?$',
    description:
      'Optional receipt or payment date in ISO format (YYYY-MM-DD). Stored on Sanka Payment Date (due_date / 支払日).',
  },
  reimburse_date: {
    type: 'string',
    pattern: '^\\d{4}-\\d{2}-\\d{2}(?:[T\\s].*)?$',
    description: 'Optional reimbursement date in ISO format (YYYY-MM-DD).',
  },
  base_currency: {
    type: 'number',
    minimum: 0,
    description:
      'Optional explicit amount in the workspace base currency. Omit to let Sanka calculate FX conversion automatically; set only when the receipt or payment record supplies an authoritative base amount.',
  },
  status: {
    type: 'string',
    enum: [...EXPENSE_STATUSES],
    default: 'submitted',
    description: 'Expense status. Defaults to submitted.',
  },
  company_id: {
    type: 'string',
    minLength: 1,
    description: 'Optional supplier company UUID.',
  },
  contact_id: {
    type: 'string',
    minLength: 1,
    description: 'Optional supplier contact UUID.',
  },
  attachment_file_ids: {
    type: 'array',
    items: { type: 'string', minLength: 1 },
    maxItems: 10,
    description:
      'Optional file_id values returned by upload_flow_expense_receipt. Include every receipt uploaded for this expense.',
  },
  language: {
    type: 'string',
    enum: [...LANGUAGES],
    default: 'en',
  },
};

const normalizeExpenseDraft = (
  args: Record<string, unknown> | undefined,
): { ok: true; draft: NormalizedExpenseDraft } | { ok: false; error: string } => {
  const expected = readString(args?.['expected_workspace_id']);
  if (!expected) return { ok: false, error: '`expected_workspace_id` is required.' };

  const description = readString(args?.['description']);
  if (!description) return { ok: false, error: '`description` is required.' };

  const rawAmount = args?.['amount'];
  if (typeof rawAmount !== 'number' || !Number.isFinite(rawAmount) || rawAmount <= 0) {
    return { ok: false, error: '`amount` must be a positive number.' };
  }

  const rawCurrency = readString(args?.['currency'])?.toUpperCase();
  if (!rawCurrency || !/^[A-Z]{3}$/.test(rawCurrency)) {
    return { ok: false, error: '`currency` must be a three-letter ISO currency code such as JPY or USD.' };
  }

  const rawStatus = readString(args?.['status']) ?? 'submitted';
  if (!(EXPENSE_STATUSES as readonly string[]).includes(rawStatus)) {
    return { ok: false, error: `\`status\` must be one of ${EXPENSE_STATUSES.join(', ')}.` };
  }

  const rawBaseCurrency = args?.['base_currency'];
  if (
    rawBaseCurrency !== undefined &&
    (typeof rawBaseCurrency !== 'number' || !Number.isFinite(rawBaseCurrency) || rawBaseCurrency < 0)
  ) {
    return { ok: false, error: '`base_currency` must be a non-negative number.' };
  }

  const paymentDate = readString(args?.['payment_date']);
  const reimburseDate = readString(args?.['reimburse_date']);
  const companyId = readString(args?.['company_id']);
  const contactId = readString(args?.['contact_id']);
  const attachmentFileIds = [...new Set(readStringArray(args?.['attachment_file_ids']))];
  const language: Language = args?.['language'] === 'ja' ? 'ja' : 'en';

  return {
    ok: true,
    draft: {
      expected_workspace_id: expected,
      description,
      amount: rawAmount,
      currency: rawCurrency,
      ...(paymentDate ? { payment_date: paymentDate } : undefined),
      ...(reimburseDate ? { reimburse_date: reimburseDate } : undefined),
      ...(typeof rawBaseCurrency === 'number' ? { base_currency: rawBaseCurrency } : undefined),
      status: rawStatus as ExpenseStatus,
      ...(companyId ? { company_id: companyId } : undefined),
      ...(contactId ? { contact_id: contactId } : undefined),
      attachment_file_ids: attachmentFileIds,
      language,
    },
  };
};

const computeExpenseReviewToken = (draft: NormalizedExpenseDraft): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        draft.expected_workspace_id,
        draft.description,
        draft.amount,
        draft.currency,
        draft.payment_date ?? null,
        draft.reimburse_date ?? null,
        draft.base_currency ?? null,
        draft.status,
        draft.company_id ?? null,
        draft.contact_id ?? null,
        draft.attachment_file_ids,
        draft.language,
      ]),
    )
    .digest('hex');

const reviewTokenMatches = (candidate: string, expected: string): boolean => {
  if (!/^[a-f0-9]{64}$/.test(candidate)) return false;
  return timingSafeEqual(Buffer.from(candidate, 'utf8'), Buffer.from(expected, 'utf8'));
};

const expenseStatusLabelJa = (status: string): string => {
  switch (status) {
    case 'submitted':
      return '提出済み';
    case 'approved':
      return '承認済み';
    case 'reimbursed':
      return '払い戻し済み';
    default:
      return status;
  }
};

const formatPreviewSummary = (draft: NormalizedExpenseDraft): string => {
  const receiptCount = draft.attachment_file_ids.length;
  if (draft.language === 'ja') {
    const parts = [
      `経費プレビュー（未作成）: ${draft.description} / ${draft.amount} ${draft.currency}`,
      draft.payment_date ? `支払日: ${draft.payment_date}` : undefined,
      draft.base_currency !== undefined ? `基準通貨額: ${draft.base_currency}` : undefined,
      `ステータス: ${expenseStatusLabelJa(draft.status)}（${draft.status}）`,
      receiptCount > 0 ? `添付レシート: ${receiptCount}件` : '添付レシート: なし',
    ].filter(Boolean);
    return `${parts.join('、')}。内容を確認のうえ、ユーザー承認後に submit_flow_expense を実行してください。`;
  }

  const parts = [
    `Expense preview (not yet created): ${draft.description} — ${draft.amount} ${draft.currency}`,
    draft.payment_date ? `payment date ${draft.payment_date}` : undefined,
    draft.base_currency !== undefined ? `base currency ${draft.base_currency}` : undefined,
    `status ${draft.status}`,
    receiptCount > 0 ? `${receiptCount} receipt attachment(s)` : 'no receipt attachment',
  ].filter(Boolean);
  return `${parts.join(
    ', ',
  )}. Confirm these details with the user, then call submit_flow_expense with this exact review_token.`;
};

const readAttachedFiles = async (
  reqContext: Parameters<McpTool['handler']>[0]['reqContext'],
  expenseId: string,
  headers: Record<string, string>,
): Promise<{ ok: true; files: Array<Record<string, unknown>>; total: number } | { ok: false }> => {
  try {
    const response = await reqContext.client.public.expenses.listFiles(
      expenseId,
      { page: 1, page_size: 100 },
      { headers, maxRetries: 0 },
    );
    const items =
      Array.isArray(response?.items) ?
        response.items
          .map((item) => readRecord(item))
          .filter((item): item is Record<string, unknown> => !!item)
      : [];
    const total =
      typeof response?.total === 'number' && Number.isFinite(response.total) ? response.total : items.length;
    return { ok: true, files: items, total };
  } catch {
    return { ok: false };
  }
};

const normalizeExpenseListItem = (raw: Record<string, unknown>): Record<string, unknown> => {
  const properties = readRecord(raw['properties']) ?? raw;
  const id = readString(raw['id']) ?? readString(properties['id']) ?? readString(properties['expense_id']);
  const recordIdRaw = raw['record_id'] ?? properties['id_pm'];
  const idPm =
    typeof recordIdRaw === 'number' ? recordIdRaw
    : typeof recordIdRaw === 'string' && /^\d+$/.test(recordIdRaw) ? Number.parseInt(recordIdRaw, 10)
    : undefined;
  const dueDate = readString(properties['due_date']);
  return {
    ...(id ? { id, expense_id: id } : undefined),
    ...(idPm !== undefined ? { id_pm: idPm } : undefined),
    ...(readString(properties['description']) ?
      { description: readString(properties['description']) }
    : undefined),
    ...(typeof properties['amount'] === 'number' ? { amount: properties['amount'] } : undefined),
    ...(readString(properties['currency']) ? { currency: readString(properties['currency']) } : undefined),
    ...(typeof properties['base_currency'] === 'number' ?
      { base_currency: properties['base_currency'] }
    : undefined),
    ...(dueDate ? { due_date: dueDate, payment_date: dueDate } : undefined),
    ...(readString(properties['reimburse_date']) ?
      { reimburse_date: readString(properties['reimburse_date']) }
    : undefined),
    ...(readString(properties['status']) ? { status: readString(properties['status']) } : undefined),
    ...(readString(properties['created_at']) ?? readString(raw['created_at']) ?
      { created_at: readString(properties['created_at']) ?? readString(raw['created_at']) }
    : undefined),
  };
};

export const uploadFlowExpenseReceiptTool: McpTool = {
  metadata: {
    resource: 'expenses',
    operation: 'write',
    tags: ['flow', 'app', 'expenses'],
    httpMethod: 'post',
    httpPath: '/api/v2/expenses/files',
    operationId: 'public.expenses.uploadAttachment',
  },
  tool: {
    name: 'upload_flow_expense_receipt',
    title: 'Upload expense receipt',
    description:
      'Upload a user-attached receipt image or PDF to the connected Sanka workspace and return a file_id for preview_flow_expense and submit_flow_expense. Does not create an expense record by itself. Pass receipt_file when the user attached a receipt image/PDF in chat, or filename plus content_base64 otherwise. Preserves original receipt bytes; do not replace a receipt with extracted text.',
    inputSchema: {
      type: 'object',
      properties: {
        expected_workspace_id: EXPENSE_DRAFT_PROPERTIES.expected_workspace_id,
        receipt_file: OPENAI_RECEIPT_FILE_SCHEMA,
        filename: {
          type: 'string',
          minLength: 1,
          description: 'Receipt filename when passing content_base64 or overriding the attached file name.',
        },
        content_base64: {
          type: 'string',
          minLength: 1,
          description: 'Base64-encoded receipt bytes when receipt_file is not used.',
        },
        mime_type: {
          type: 'string',
          description: 'Optional MIME type override, such as image/jpeg, image/png, or application/pdf.',
        },
      },
      required: ['expected_workspace_id'],
      additionalProperties: false,
    },
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Upload expense receipt',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      'openai/fileParams': ['receipt_file'],
    },
  },
  handler: async ({ reqContext, args }) => {
    const denied = requireAuthentication({ reqContext, toolTitle: 'Upload expense receipt' });
    if (denied) return denied;
    const expected = readString(args?.['expected_workspace_id']);
    if (!expected) return asErrorResult('`expected_workspace_id` is required.');

    const binding = await workflowWorkspaceHeaders(reqContext, expected);
    if (binding.error) return binding.error;

    const resolved = await resolveReceiptFileFromArgs(args);
    if (!resolved.ok) return asErrorResult(resolved.error);

    const headers = { ...binding.headers, 'X-Workspace-Code': expected };
    const uploaded = (await reqContext.client.public.expenses.uploadAttachment(
      { file: resolved.file },
      { headers, maxRetries: 0 },
    )) as unknown as Record<string, unknown>;
    const fileId = readString(uploaded['file_id']) ?? readString(uploaded['id']);
    if (!fileId) {
      return asErrorResult('Sanka did not return a file_id for the uploaded receipt.');
    }

    const filename = readString(uploaded['filename']) ?? resolved.filename;
    return {
      content: [
        {
          type: 'text',
          text: `Uploaded receipt ${filename} (file_id: ${fileId}). Pass attachment_file_ids: ["${fileId}"] to preview_flow_expense and submit_flow_expense.`,
        },
      ],
      structuredContent: {
        ...uploaded,
        ok: true,
        file_id: fileId,
        filename,
        mime_type: resolved.mimeType,
        byte_length: resolved.byteLength,
        workspace_id: expected,
      },
    };
  },
};

export const previewFlowExpenseTool: McpTool = {
  metadata: {
    resource: 'expenses',
    operation: 'read',
    tags: ['flow', 'app', 'expenses'],
  },
  tool: {
    name: 'preview_flow_expense',
    title: 'Preview expense submission',
    description:
      'Prepare a reviewed expense draft in the connected Sanka workspace and return a SHA-256 review_token for explicit user confirmation. Does not create any expense record. If the user provided a receipt image or PDF, upload it first with upload_flow_expense_receipt and include its file_id in attachment_file_ids. Show the exact description, amount, currency, payment date, status (default submitted), and attached receipt count to the user before calling submit_flow_expense.',
    inputSchema: {
      type: 'object',
      properties: EXPENSE_DRAFT_PROPERTIES,
      required: ['expected_workspace_id', 'description', 'amount', 'currency'],
      additionalProperties: false,
    },
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Preview expense submission',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const denied = requireAuthentication({ reqContext, toolTitle: 'Preview expense submission' });
    if (denied) return denied;
    const normalized = normalizeExpenseDraft(args);
    if (!normalized.ok) return asErrorResult(normalized.error);
    const { draft } = normalized;

    const binding = await workflowWorkspaceHeaders(reqContext, draft.expected_workspace_id);
    if (binding.error) return binding.error;

    const reviewToken = computeExpenseReviewToken(draft);
    return {
      content: [{ type: 'text', text: formatPreviewSummary(draft) }],
      structuredContent: {
        ok: true,
        status: 'ready',
        requires_confirmation: true,
        workspace_id: draft.expected_workspace_id,
        review_token: reviewToken,
        expense_draft: {
          description: draft.description,
          amount: draft.amount,
          currency: draft.currency,
          ...(draft.payment_date ?
            { payment_date: draft.payment_date, due_date: draft.payment_date }
          : undefined),
          ...(draft.reimburse_date ? { reimburse_date: draft.reimburse_date } : undefined),
          ...(draft.base_currency !== undefined ? { base_currency: draft.base_currency } : undefined),
          status: draft.status,
          ...(draft.company_id ? { company_id: draft.company_id } : undefined),
          ...(draft.contact_id ? { contact_id: draft.contact_id } : undefined),
          attachment_file_ids: draft.attachment_file_ids,
        },
      },
    };
  },
};

export const submitFlowExpenseTool: McpTool = {
  metadata: {
    resource: 'expenses',
    operation: 'write',
    tags: ['flow', 'app', 'expenses'],
    httpMethod: 'post',
    httpPath: '/api/v2/expenses',
    operationId: 'public.expenses.create',
  },
  tool: {
    name: 'submit_flow_expense',
    title: 'Submit expense',
    description:
      'Create one expense in the connected Sanka workspace after the user confirms the reviewed preview. Requires expected_workspace_id, the exact review_token returned by preview_flow_expense, and the exact reviewed expense fields (including attachment_file_ids when a receipt was uploaded). Writes never retry automatically. If a submission times out or returns an unknown outcome, inspect saved expenses with list_flow_expenses or get_flow_expense instead of submitting again.',
    inputSchema: {
      type: 'object',
      properties: {
        ...EXPENSE_DRAFT_PROPERTIES,
        review_token: {
          type: 'string',
          pattern: '^[a-f0-9]{64}$',
          description:
            'The SHA-256 fingerprint returned by preview_flow_expense. Detects changes to workspace, language, or expense fields; it is not an authentication credential.',
        },
      },
      required: ['expected_workspace_id', 'review_token', 'description', 'amount', 'currency'],
      additionalProperties: false,
    },
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Submit expense',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }): Promise<ToolCallResult> => {
    const denied = requireAuthentication({ reqContext, toolTitle: 'Submit expense' });
    if (denied) return denied;
    const normalized = normalizeExpenseDraft(args);
    if (!normalized.ok) return asErrorResult(normalized.error);
    const { draft } = normalized;

    const reviewToken = readString(args?.['review_token']) ?? '';
    const expectedToken = computeExpenseReviewToken(draft);
    if (!reviewTokenMatches(reviewToken, expectedToken)) {
      return {
        ...asErrorResult(
          'Expense details, language, or workspace changed since preview. No expense was created. Call preview_flow_expense again and confirm the updated details with the user before submitting.',
        ),
        structuredContent: { ok: false, error: 'REVIEW_TOKEN_MISMATCH' },
      };
    }

    const binding = await workflowWorkspaceHeaders(reqContext, draft.expected_workspace_id);
    if (binding.error) return binding.error;
    const headers = { ...binding.headers, 'X-Workspace-Code': draft.expected_workspace_id };

    const createBody: ExpenseCreateParams = {
      description: draft.description,
      amount: draft.amount,
      currency: draft.currency,
      status: draft.status,
      ...(draft.payment_date ? { due_date: draft.payment_date } : undefined),
      ...(draft.reimburse_date ? { reimburse_date: draft.reimburse_date } : undefined),
      ...(draft.base_currency !== undefined ? { base_currency: draft.base_currency } : undefined),
      ...(draft.company_id ? { company_id: draft.company_id } : undefined),
      ...(draft.contact_id ? { contact_id: draft.contact_id } : undefined),
      ...(draft.attachment_file_ids.length > 0 ?
        {
          attachment_file: {
            files: draft.attachment_file_ids.map((file_id) => ({ file_id })),
          },
        }
      : undefined),
    };

    const created = (await reqContext.client.public.expenses.create(createBody, {
      headers,
      maxRetries: 0,
    })) as unknown as Record<string, unknown>;
    const expenseId = readString(created['expense_id']) ?? readString(created['id']);
    if (!expenseId) {
      return asErrorResult(
        'Sanka did not return a saved expense_id. Inspect saved expenses with list_flow_expenses before retrying.',
      );
    }

    // Independent readback using the same pinned workspace headers; never fail or retry the write.
    let savedExpense: Record<string, unknown> | undefined;
    try {
      savedExpense = (await reqContext.client.public.expenses.retrieve(
        expenseId,
        {},
        { headers, maxRetries: 0 },
      )) as unknown as Record<string, unknown>;
    } catch {
      savedExpense = undefined;
    }

    const filesReadback =
      draft.attachment_file_ids.length > 0 || savedExpense ?
        await readAttachedFiles(reqContext, expenseId, headers)
      : undefined;

    const readbackVerified =
      Boolean(savedExpense) && (draft.attachment_file_ids.length === 0 || Boolean(filesReadback?.ok));
    const attachedFiles = filesReadback?.ok ? filesReadback.files : undefined;
    const attachmentCount = filesReadback?.ok ? filesReadback.total : undefined;
    const attachmentVerification =
      draft.attachment_file_ids.length > 0 ?
        filesReadback?.ok ?
          {
            status: filesReadback.total >= draft.attachment_file_ids.length ? 'verified' : 'mismatch',
            ok: filesReadback.total >= draft.attachment_file_ids.length,
            mutation_succeeded: true,
            expected_uploaded_file_ids: draft.attachment_file_ids,
            attached_file_count: filesReadback.total,
          }
        : {
            status: 'unverified',
            ok: false,
            mutation_succeeded: true,
            expected_uploaded_file_ids: draft.attachment_file_ids,
            message: 'Expense was created, but attached-file readback failed. Check with get_flow_expense.',
          }
      : undefined;

    const savedStatus = readString(savedExpense?.['status']) ?? draft.status;
    const savedDueDate = readString(savedExpense?.['due_date']) ?? draft.payment_date;
    const summaryText =
      draft.language === 'ja' ?
        readbackVerified ?
          `経費を作成しました（ID: ${expenseId}、${draft.description}、${draft.amount} ${
            draft.currency
          }、ステータス: ${expenseStatusLabelJa(savedStatus)}（${savedStatus}）${
            attachmentCount ? `、添付ファイル: ${attachmentCount}件` : ''
          }）。`
        : `経費を作成しました（ID: ${expenseId}）が、保存後の再取得に失敗しました。再送信せず get_flow_expense で状態を確認してください。`
      : readbackVerified ?
        `Submitted expense ${expenseId}: ${draft.description} (${draft.amount} ${
          draft.currency
        }, status: ${savedStatus}${attachmentCount ? `, ${attachmentCount} attached file(s)` : ''}).`
      : `Created expense ${expenseId}, but saved readback could not be verified. Do not submit again; inspect it with get_flow_expense.`;

    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: {
        ...created,
        ...(savedExpense ?? undefined),
        id: expenseId,
        expense_id: expenseId,
        workspace_id: draft.expected_workspace_id,
        status: savedStatus,
        ...(savedDueDate ? { due_date: savedDueDate, payment_date: savedDueDate } : undefined),
        saved_readback: readbackVerified ? 'verified' : 'unverified',
        ...(attachedFiles ? { attached_files: attachedFiles } : undefined),
        ...(attachmentCount !== undefined ? { attachment_file_count: attachmentCount } : undefined),
        ...(attachmentVerification ? { attachment_verification: attachmentVerification } : undefined),
      },
    };
  },
};

export const getFlowExpenseTool: McpTool = {
  metadata: {
    resource: 'expenses',
    operation: 'read',
    tags: ['flow', 'app', 'expenses'],
    httpMethod: 'get',
    httpPath: '/api/v2/expenses/{expense_id}',
    operationId: 'public.expenses.retrieve',
  },
  tool: {
    name: 'get_flow_expense',
    title: 'Review saved expense',
    description:
      'Read a saved expense and its attached receipt files in the connected Sanka workspace. Use this for read-only verification after submit_flow_expense or timeout recovery.',
    inputSchema: {
      type: 'object',
      properties: {
        expense_id: { type: 'string', minLength: 1 },
        expected_workspace_id: EXPENSE_DRAFT_PROPERTIES.expected_workspace_id,
      },
      required: ['expense_id', 'expected_workspace_id'],
      additionalProperties: false,
    },
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'Review saved expense',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const denied = requireAuthentication({ reqContext, toolTitle: 'Review saved expense' });
    if (denied) return denied;
    const expected = readString(args?.['expected_workspace_id']);
    const expenseId = readString(args?.['expense_id']);
    if (!expected || !expenseId) return asErrorResult('Expense and workspace are required.');

    const binding = await workflowWorkspaceHeaders(reqContext, expected);
    if (binding.error) return binding.error;
    const headers = { ...binding.headers, 'X-Workspace-Code': expected };

    const expense = (await reqContext.client.public.expenses.retrieve(
      expenseId,
      {},
      { headers, maxRetries: 0 },
    )) as unknown as Record<string, unknown>;
    const resolvedId = readString(expense['id']) ?? readString(expense['expense_id']);
    if (!resolvedId) return asErrorResult('The saved expense could not be identified.');

    const filesReadback = await readAttachedFiles(reqContext, resolvedId, headers);
    const dueDate = readString(expense['due_date']);
    const description = readString(expense['description']);
    return {
      content: [
        {
          type: 'text',
          text: `Read back saved expense ${description ? `${description} (${resolvedId})` : resolvedId}${
            filesReadback.ok ? ` with ${filesReadback.total} attached file(s).` : '.'
          }`,
        },
      ],
      structuredContent: {
        ...expense,
        id: resolvedId,
        expense_id: resolvedId,
        workspace_id: expected,
        ...(dueDate ? { payment_date: dueDate } : undefined),
        ...(filesReadback.ok ?
          { attached_files: filesReadback.files, attachment_file_count: filesReadback.total }
        : { attachment_readback: 'unverified' }),
      },
    };
  },
};

export const listFlowExpensesTool: McpTool = {
  metadata: {
    resource: 'expenses',
    operation: 'read',
    tags: ['flow', 'app', 'expenses'],
    httpMethod: 'get',
    httpPath: '/api/v2/expenses',
    operationId: 'public.expenses.list',
  },
  tool: {
    name: 'list_flow_expenses',
    title: 'List expenses',
    description:
      'List or search recent expenses in the connected Sanka workspace. Use this to inspect existing expenses or check whether a submission already landed before creating a new expense.',
    inputSchema: {
      type: 'object',
      properties: {
        expected_workspace_id: EXPENSE_DRAFT_PROPERTIES.expected_workspace_id,
        search: { type: 'string', minLength: 1, maxLength: 200 },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        page: { type: 'integer', minimum: 1, maximum: 1000, default: 1 },
      },
      required: ['expected_workspace_id'],
      additionalProperties: false,
    },
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: 'List expenses',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const denied = requireAuthentication({ reqContext, toolTitle: 'List expenses' });
    if (denied) return denied;
    const expected = readString(args?.['expected_workspace_id']);
    if (!expected) return asErrorResult('`expected_workspace_id` is required.');

    const binding = await workflowWorkspaceHeaders(reqContext, expected);
    if (binding.error) return binding.error;
    const headers = { ...binding.headers, 'X-Workspace-Code': expected };

    const rawLimit =
      typeof args?.['limit'] === 'number' && Number.isInteger(args['limit']) ? args['limit'] : 10;
    const rawPage = typeof args?.['page'] === 'number' && Number.isInteger(args['page']) ? args['page'] : 1;
    const limit = Math.max(1, Math.min(50, rawLimit));
    const page = Math.max(1, rawPage);
    const search = readString(args?.['search']);

    const response = (await reqContext.client.v2Get<Record<string, unknown>>('/expenses', {
      query: { limit, page, ...(search ? { search } : undefined) },
      headers,
      maxRetries: 0,
    })) as unknown as Record<string, unknown>;
    const data = readRecord(response['data']) ?? response;
    const rawItems = Array.isArray(data['items']) ? data['items'] : [];
    const items = rawItems
      .map((item) => readRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, limit)
      .map(normalizeExpenseListItem);
    const total =
      typeof data['total'] === 'number' && Number.isFinite(data['total']) ? data['total'] : items.length;

    return {
      content: [
        {
          type: 'text',
          text: `Returned ${items.length} of ${total} expense(s) in the connected workspace.`,
        },
      ],
      structuredContent: {
        workspace_id: expected,
        count: items.length,
        total,
        page,
        items,
      },
    };
  },
};

export const flowExpenseTools: McpTool[] = [
  uploadFlowExpenseReceiptTool,
  previewFlowExpenseTool,
  submitFlowExpenseTool,
  getFlowExpenseTool,
  listFlowExpensesTool,
];

export const FLOW_EXPENSE_TOOL_NAMES = flowExpenseTools.map(({ tool }) => tool.name);
