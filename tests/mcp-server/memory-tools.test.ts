import { getCapabilityGuidanceTool } from '../../packages/mcp-server/src/capability-guidance-tools';
import {
  MEMORY_TOOL_NAMES,
  memoryForgetTool,
  memorySaveTool,
  memorySearchTool,
} from '../../packages/mcp-server/src/memory-tools';
import { validateToolArguments } from '../../packages/mcp-server/src/tool-argument-validator';
import type { McpTool } from '../../packages/mcp-server/src/types';
import { envelope, firstTextContent, sendThroughSDK, type V2Request } from './crm/helpers';

const API = 'http://localhost:5000/api/v2';
const MY_MEMORY = `${API}/desk/my/memory`;
const SESSION = `${API}/auth/session`;
const ENTRY_ID = '5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const PINNED = { 'x-sanka-mcp': 'true', 'x-sanka-expected-workspace-id': 'ws-1' };

const session = () => envelope({ current_workspace: { id: 'ws-1', code: '10101010', name: 'Acme' } });
const readSession: V2Request = { method: 'GET', url: SESSION };
const apiError = (status: number, code: string, message: string) =>
  new Response(
    JSON.stringify({ success: false, error: { code, message, details: {} }, meta: { ctx_id: 'ctx-m' } }),
    {
      status,
      headers: { 'Content-Type': 'application/json' },
    },
  );
const entry = (scope: 'personal' | 'workspace', content: string) => ({
  id: ENTRY_ID,
  scope,
  kind: 'preference',
  tier: 'recall',
  content,
  updated_at: '2026-12-14T09:00:00Z',
  status: 'active',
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
    name: 'memory_search sends the query and says what memory was left out',
    tool: memorySearchTool,
    args: { query: 'e-mail language', scope: 'all', limit: 3 },
    responses: [
      envelope({
        memories: [entry('personal', 'Aiko writes customer e-mails in Japanese')],
        personal_read: true,
        workspace_read: false,
      }),
    ],
    requests: [{ method: 'GET', url: `${MY_MEMORY}/search?query=e-mail%20language&scope=all&limit=3` }],
    structuredContent: {
      memories: [{ id: ENTRY_ID, scope: 'personal', content: 'Aiko writes customer e-mails in Japanese' }],
      personal_read: true,
      workspace_read: false,
    },
    text: ['[personal] Aiko writes customer e-mails in Japanese', 'Not read: workspace memory is off here.'],
  },
  {
    name: 'memory_save saves a personal core memory in the pinned workspace, without a section',
    tool: memorySaveTool,
    args: {
      content: 'Prefers replies in Japanese',
      scope: 'personal',
      kind: 'preference',
      core: true,
      section: 'voice',
    },
    responses: [
      session(),
      envelope({ status: 'saved', entry: entry('personal', 'Prefers replies in Japanese') }),
    ],
    requests: [
      readSession,
      {
        method: 'POST',
        url: `${MY_MEMORY}/remember`,
        headers: PINNED,
        body: { content: 'Prefers replies in Japanese', scope: 'personal', kind: 'preference', tier: 'core' },
      },
    ],
    structuredContent: { status: 'saved', memory_id: ENTRY_ID, scope: 'personal' },
  },
  ...[
    ['saved', 'published', 'in use at once'],
    ['proposed', 'proposed', 'Say it was suggested, not saved.'],
  ].map(([apiStatus = '', status = '', fact = '']) => ({
    name: `memory_save reports a workspace save the API answers ${apiStatus} as ${status}`,
    tool: memorySaveTool,
    args: { content: 'Quotes are in JPY', scope: 'workspace', kind: 'rule', section: 'pricing' },
    responses: [session(), envelope({ status: apiStatus, entry: entry('workspace', 'Quotes are in JPY') })],
    requests: [
      readSession,
      {
        method: 'POST',
        url: `${MY_MEMORY}/remember`,
        headers: PINNED,
        body: {
          content: 'Quotes are in JPY',
          scope: 'workspace',
          kind: 'rule',
          tier: 'recall',
          section: 'pricing',
        },
      },
    ],
    structuredContent: { status, scope: 'workspace' },
    text: [fact],
  })),
  {
    name: 'memory_save tells the model not to retry when Learn from my chats is off',
    tool: memorySaveTool,
    args: { content: 'Prefers replies in Japanese', scope: 'personal' },
    responses: [session(), apiError(409, 'DESK_MEMORY_LEARNING_OFF', 'Learn from my chats is off.')],
    requests: [
      readSession,
      {
        method: 'POST',
        url: `${MY_MEMORY}/remember`,
        headers: PINNED,
        body: { content: 'Prefers replies in Japanese', scope: 'personal', kind: 'fact', tier: 'recall' },
      },
    ],
    isError: true,
    structuredContent: { ok: false, status_code: 409, code: 'DESK_MEMORY_LEARNING_OFF', retryable: false },
    text: ['Nothing was saved (DESK_MEMORY_LEARNING_OFF)', 'Do not retry.'],
  },
  {
    name: 'memory_forget deletes the entry in the pinned workspace',
    tool: memoryForgetTool,
    args: { memory_id: ENTRY_ID },
    responses: [session(), envelope({ deleted: true })],
    requests: [readSession, { method: 'DELETE', url: `${MY_MEMORY}/${ENTRY_ID}`, headers: PINNED }],
    structuredContent: { status: 'forgotten', memory_id: ENTRY_ID },
  },
  {
    name: "memory_forget says only the person's own memory can be forgotten",
    tool: memoryForgetTool,
    args: { memory_id: ENTRY_ID },
    responses: [session(), apiError(404, 'DESK_MEMORY_NOT_FOUND', 'That memory does not exist.')],
    requests: [readSession, { method: 'DELETE', url: `${MY_MEMORY}/${ENTRY_ID}`, headers: PINNED }],
    isError: true,
    structuredContent: { code: 'DESK_MEMORY_NOT_FOUND' },
    text: ['Workspace memory is removed by a Memory manager'],
  },
  ...['Remember that I prefer replies in Japanese', '日本語で返信することを覚えておいて'].map((intent) => ({
    name: `get_capability_guidance sends "${intent}" to the memory tools`,
    tool: getCapabilityGuidanceTool,
    args: { intent },
    responses: [],
    requests: [],
    structuredContent: {
      guidance: { intent_family: 'sanka_bot_memory', recommended_tools: MEMORY_TOOL_NAMES },
    },
  })),
  {
    name: 'get_capability_guidance leaves a reminder to do something to the other tools',
    tool: getCapabilityGuidanceTool,
    args: { intent: 'Remember to send the invoice to Acme tomorrow' },
    responses: [],
    requests: [],
    structuredContent: { guidance: { intent_family: 'general_sanka_capability' } },
  },
];

describe('Sanka Bot memory tools (memory_*)', () => {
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

  it('publishes the memory tool names and input schemas', () => {
    expect(
      [memorySearchTool, memorySaveTool, memoryForgetTool].map((tool) => [
        tool.tool.name,
        tool.tool.inputSchema['required'] ?? [],
        Object.keys(tool.tool.inputSchema['properties'] ?? {}),
      ]),
    ).toEqual([
      ['memory_search', [], ['query', 'scope', 'limit']],
      ['memory_save', ['content', 'scope'], ['content', 'scope', 'kind', 'core', 'section', 'supersedes']],
      ['memory_forget', ['memory_id'], ['memory_id']],
    ]);
  });
});
