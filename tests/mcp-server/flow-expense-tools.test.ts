import dns from 'node:dns/promises';
import Sanka from 'sanka-sdk';
import {
  getFlowExpenseTool,
  listFlowExpensesTool,
  previewFlowExpenseTool,
  submitFlowExpenseTool,
  uploadFlowExpenseReceiptTool,
} from '../../packages/mcp-server/src/flow-expense-tools';
import { crmUploadExpenseAttachmentTool } from '../../packages/mcp-server/src/crm-tools';
import { executeHandler } from '../../packages/mcp-server/src/server';

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PDF_BYTES = Buffer.from('%PDF-1.4\nreceipt\n%%EOF\n', 'utf8');

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ success: status < 400, data, meta: { ctx_id: 'ctx-test' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('Flow receipt-to-expense tools', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('uploads a ChatGPT receipt_file, previews, submits with workspace pinning, and reads back', async () => {
    jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
    global.fetch = jest.fn(async (input) => {
      expect(String(input)).toBe('https://files.oaiusercontent.com/file-taxi.jpg?sig=ok');
      return new Response(JPEG_BYTES, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    }) as typeof fetch;

    const requests: { method: string; url: string; headers: Headers; body: unknown }[] = [];
    const client = new Sanka({
      apiKey: 'soat_test',
      baseURL: 'https://api.example.test',
      maxRetries: 0,
      fetch: async (input, init) => {
        const url = String(input);
        if (!url.includes('/api/v2/')) return new Response();
        const method = String(init?.method ?? 'GET').toUpperCase();
        requests.push({ method, url, headers: new Headers(init?.headers), body: init?.body });
        if (url.endsWith('/auth/session')) {
          return jsonResponse({ current_workspace: { id: 'ws-1' } });
        }
        if (url.endsWith('/api/v2/expenses/files') && method === 'POST') {
          const form = await new Request(url, { ...init, duplex: 'half' } as RequestInit).formData();
          const uploadedFile = form.get('file') as File;
          expect(uploadedFile.name).toBe('taxi-receipt.jpg');
          expect(uploadedFile.type).toBe('image/jpeg');
          expect(Buffer.from(await uploadedFile.arrayBuffer())).toEqual(JPEG_BYTES);
          return jsonResponse({ ok: true, file_id: 'file-receipt-1', filename: 'taxi-receipt.jpg' });
        }
        if (url.endsWith('/api/v2/expenses') && method === 'POST') {
          return jsonResponse({ id: 'exp-1', record_id: '42', properties: { status: 'submitted' } });
        }
        if (url.endsWith('/api/v2/expenses/exp-1') && method === 'GET') {
          return jsonResponse({
            id: 'exp-1',
            record_id: '42',
            properties: {
              description: 'Taxi from Haneda Airport',
              amount: 6800,
              currency: 'JPY',
              due_date: '2026-12-10',
              status: 'submitted',
            },
          });
        }
        if (url.includes('/api/v2/expenses/exp-1/files') && method === 'GET') {
          return jsonResponse({
            items: [{ file_id: 'file-receipt-1', name: 'taxi-receipt.jpg' }],
            total: 1,
          });
        }
        throw new Error(`Unexpected request ${method} ${url}`);
      },
    });
    const reqContext = { client };

    const upload = await executeHandler({
      mcpTool: uploadFlowExpenseReceiptTool,
      reqContext,
      args: {
        expected_workspace_id: 'ws-1',
        receipt_file: {
          file_id: 'file-taxi',
          file_name: 'taxi-receipt.jpg',
          download_url: 'https://files.oaiusercontent.com/file-taxi.jpg?sig=ok',
        },
      },
    });
    expect(upload.isError).not.toBe(true);
    expect(upload.structuredContent).toMatchObject({
      ok: true,
      file_id: 'file-receipt-1',
      filename: 'taxi-receipt.jpg',
      mime_type: 'image/jpeg',
    });

    const draftArgs = {
      expected_workspace_id: 'ws-1',
      description: 'Taxi from Haneda Airport',
      amount: 6800,
      currency: 'jpy',
      payment_date: '2026-12-10',
      attachment_file_ids: ['file-receipt-1'],
    };
    const preview = await executeHandler({ mcpTool: previewFlowExpenseTool, reqContext, args: draftArgs });
    expect(preview.isError).not.toBe(true);
    const reviewToken = String(preview.structuredContent?.['review_token'] ?? '');
    expect(reviewToken).toMatch(/^[a-f0-9]{64}$/);
    expect(requests.filter((r) => r.method === 'POST' && r.url.endsWith('/api/v2/expenses'))).toHaveLength(0);

    const submitted = await executeHandler({
      mcpTool: submitFlowExpenseTool,
      reqContext,
      args: { ...draftArgs, review_token: reviewToken },
    });
    expect(submitted.isError).not.toBe(true);
    expect(submitted.structuredContent).toMatchObject({
      expense_id: 'exp-1',
      status: 'submitted',
      due_date: '2026-12-10',
      payment_date: '2026-12-10',
      saved_readback: 'verified',
      attachment_file_count: 1,
      attachment_verification: { status: 'verified', ok: true },
    });

    const createReq = requests.find((r) => r.method === 'POST' && r.url.endsWith('/api/v2/expenses'))!;
    expect(createReq.headers.get('X-Workspace-Code')).toBe('ws-1');
    expect(createReq.headers.get('X-Sanka-Expected-Workspace-ID')).toBe('ws-1');
    expect(JSON.parse(String(createReq.body))).toEqual({
      properties: {
        amount: 6800,
        attachment_file: { files: [{ file_id: 'file-receipt-1' }] },
        currency: 'JPY',
        description: 'Taxi from Haneda Airport',
        due_date: '2026-12-10',
        status: 'submitted',
      },
    });
  });

  it('rejects submit when draft changes after preview, on workspace mismatch, and never retries 503', async () => {
    let sessionWorkspace = 'ws-1';
    let createCalls = 0;
    const client = new Sanka({
      apiKey: 'soat_test',
      baseURL: 'https://api.example.test',
      maxRetries: 2,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/auth/session')) {
          return jsonResponse({ current_workspace: { id: sessionWorkspace } });
        }
        if (url.endsWith('/api/v2/expenses') && init?.method === 'POST') {
          createCalls += 1;
          return jsonResponse({ code: 'UNAVAILABLE' }, 503);
        }
        throw new Error(`Unexpected ${url}`);
      },
    });
    const reqContext = { client };
    const baseArgs = {
      expected_workspace_id: 'ws-1',
      description: 'Team lunch',
      amount: 3500,
      currency: 'JPY',
    };
    const preview = await executeHandler({ mcpTool: previewFlowExpenseTool, reqContext, args: baseArgs });
    const token = String(preview.structuredContent?.['review_token']);

    const tampered = await executeHandler({
      mcpTool: submitFlowExpenseTool,
      reqContext,
      args: { ...baseArgs, amount: 3600, review_token: token },
    });
    expect(tampered.isError).toBe(true);
    expect(tampered.structuredContent).toMatchObject({ error: 'REVIEW_TOKEN_MISMATCH' });

    sessionWorkspace = 'ws-other';
    const mismatched = await executeHandler({
      mcpTool: submitFlowExpenseTool,
      reqContext,
      args: { ...baseArgs, review_token: token },
    });
    expect(mismatched.isError).toBe(true);
    expect(mismatched.structuredContent).toMatchObject({ error: 'WORKSPACE_CONTEXT_MISMATCH' });
    expect(createCalls).toBe(0);

    sessionWorkspace = 'ws-1';
    await expect(
      executeHandler({
        mcpTool: submitFlowExpenseTool,
        reqContext,
        args: { ...baseArgs, review_token: token },
      }),
    ).rejects.toThrow();
    expect(createCalls).toBe(1);
  });

  it('keeps expense_id with saved_readback unverified when post-create readback fails', async () => {
    const client = new Sanka({
      apiKey: 'soat_test',
      baseURL: 'https://api.example.test',
      maxRetries: 0,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/auth/session')) return jsonResponse({ current_workspace: { id: 'ws-1' } });
        if (url.endsWith('/api/v2/expenses') && init?.method === 'POST') {
          return jsonResponse({ id: 'exp-99', properties: { status: 'submitted' } });
        }
        return jsonResponse({ code: 'UNAVAILABLE' }, 503);
      },
    });
    const reqContext = { client };
    const args = { expected_workspace_id: 'ws-1', description: 'Hotel', amount: 150, currency: 'USD' };
    const preview = await executeHandler({ mcpTool: previewFlowExpenseTool, reqContext, args });
    const submitted = await executeHandler({
      mcpTool: submitFlowExpenseTool,
      reqContext,
      args: { ...args, review_token: preview.structuredContent?.['review_token'] },
    });
    expect(submitted.isError).not.toBe(true);
    expect(submitted.structuredContent).toMatchObject({
      expense_id: 'exp-99',
      saved_readback: 'unverified',
    });
  });

  it.each([
    ['non-HTTPS URL', 'http://files.oaiusercontent.com/r.pdf', '93.184.216.34', new Response(PDF_BYTES)],
    ['disallowed host', 'https://evil.example.com/r.pdf', '93.184.216.34', new Response(PDF_BYTES)],
    ['private DNS IP', 'https://files.oaiusercontent.com/r.pdf', '169.254.169.254', new Response(PDF_BYTES)],
    [
      'HTML error page',
      'https://files.oaiusercontent.com/r.pdf',
      '93.184.216.34',
      new Response('<!doctype html><html>denied</html>', { headers: { 'content-type': 'text/html' } }),
    ],
  ])('blocks unsafe receipt_file download (%s) before uploading to Sanka', async (_label, url, ip, resp) => {
    jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: ip, family: 4 }] as any);
    global.fetch = jest.fn(async () => resp) as typeof fetch;
    const uploadSpy = jest.fn();
    const client = new Sanka({
      apiKey: 'soat_test',
      baseURL: 'https://api.example.test',
      fetch: async (input) => {
        if (String(input).endsWith('/auth/session'))
          return jsonResponse({ current_workspace: { id: 'ws-1' } });
        uploadSpy();
        return jsonResponse({ ok: true, file_id: 'should-not-happen' });
      },
    });
    const result = await executeHandler({
      mcpTool: uploadFlowExpenseReceiptTool,
      reqContext: { client },
      args: { expected_workspace_id: 'ws-1', receipt_file: { file_id: 'f1', download_url: url } },
    });
    expect(result.isError).toBe(true);
    expect(uploadSpy).not.toHaveBeenCalled();
  });

  it('supports receipt_file on /mcp upload_expense_attachment and pins get/list_flow_expense reads', async () => {
    jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
    global.fetch = jest.fn(async () => new Response(PDF_BYTES, { status: 200 })) as typeof fetch;

    const seenRequests: { url: string; headers: Headers }[] = [];
    const client = new Sanka({
      apiKey: 'soat_test',
      baseURL: 'https://api.example.test',
      maxRetries: 0,
      fetch: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (!url.includes('/api/v2/')) return new Response();
        if (url.endsWith('/auth/session')) return jsonResponse({ current_workspace: { id: 'ws-1' } });
        seenRequests.push({ url, headers });
        if (url.endsWith('/api/v2/expenses/files')) {
          return jsonResponse({ ok: true, file_id: 'mcp-file-1', filename: 'invoice.pdf' });
        }
        if (url.endsWith('/api/v2/expenses/exp-1')) {
          return jsonResponse({
            id: 'exp-1',
            properties: { description: 'Flight', amount: 300, currency: 'USD', due_date: '2026-12-09' },
          });
        }
        if (url.includes('/api/v2/expenses/exp-1/files')) {
          return jsonResponse({ items: [{ file_id: 'mcp-file-1', name: 'invoice.pdf' }], total: 1 });
        }
        if (url.includes('/api/v2/expenses?')) {
          return jsonResponse({
            items: [
              {
                id: 'exp-1',
                record_id: '11',
                properties: {
                  description: 'Flight',
                  amount: 300,
                  currency: 'USD',
                  due_date: '2026-12-09',
                  status: 'submitted',
                },
              },
            ],
            total: 1,
            page: 1,
          });
        }
        throw new Error(`Unexpected ${url}`);
      },
    });
    const reqContext = { client };

    const mcpUpload = await executeHandler({
      mcpTool: crmUploadExpenseAttachmentTool,
      reqContext,
      args: {
        receipt_file: {
          file_id: 'f-pdf',
          file_name: 'invoice.pdf',
          download_url: 'https://files.oaiusercontent.com/invoice.pdf',
        },
      },
    });
    expect(mcpUpload.isError).not.toBe(true);
    expect(mcpUpload.structuredContent).toMatchObject({ file_id: 'mcp-file-1' });

    const detail = await executeHandler({
      mcpTool: getFlowExpenseTool,
      reqContext,
      args: { expected_workspace_id: 'ws-1', expense_id: 'exp-1' },
    });
    expect(detail.structuredContent).toMatchObject({
      expense_id: 'exp-1',
      payment_date: '2026-12-09',
      attachment_file_count: 1,
    });

    const list = await executeHandler({
      mcpTool: listFlowExpensesTool,
      reqContext,
      args: { expected_workspace_id: 'ws-1', search: 'Flight', limit: 5 },
    });
    expect(list.structuredContent).toMatchObject({
      count: 1,
      total: 1,
      items: [{ expense_id: 'exp-1', id_pm: 11, payment_date: '2026-12-09', status: 'submitted' }],
    });
    expect(
      seenRequests.map((r) => [
        r.url,
        r.headers.get('X-Workspace-Code'),
        r.headers.get('X-Sanka-Expected-Workspace-ID'),
      ]),
    ).toEqual([
      ['https://api.example.test/api/v2/expenses/files', null, null],
      ['https://api.example.test/api/v2/expenses/exp-1', 'ws-1', 'ws-1'],
      ['https://api.example.test/api/v2/expenses/exp-1/files?page=1&page_size=100', 'ws-1', 'ws-1'],
      ['https://api.example.test/api/v2/expenses?limit=5&page=1&search=Flight', 'ws-1', 'ws-1'],
    ]);
  });
});
