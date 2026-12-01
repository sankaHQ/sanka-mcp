import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import type { ResolvedClientAuth } from '../../packages/mcp-server/src/auth';
import { requestIntegrationAccessTool } from '../../packages/mcp-server/src/integration-access-tools';
import { configureLogger } from '../../packages/mcp-server/src/logger';
import { initMcpServer, newMcpServer } from '../../packages/mcp-server/src/server';
import { describeV2Requests, envelope, type V2Request } from './crm/helpers';

// Test intent: when a person can use several integration accounts and named none, a client that
// declared form elicitation is asked and the call is sent again with the chosen account_ref, a
// declined question runs nothing, and any other client gets the accounts back to ask in the
// conversation; request_integration_access sends the person's own reason to the member route.

const API = 'http://localhost:5000/api/v2';
const session = () => envelope({ current_workspace: { id: 'ws-1', code: '10101010' } });
const OPTIONS = [
  {
    ref: 'personal:0b6c',
    app: 'hubspot',
    kind: 'personal',
    label: 'taro@acme.example',
    via: { kind: 'personal' },
    level: 'can_use',
    approval_required: false,
  },
  {
    ref: 'channel:7f21',
    app: 'hubspot',
    kind: 'workspace',
    label: 'Acme HubSpot',
    via: { kind: 'group', id: '3', name: 'Sales' },
    level: 'can_use',
    approval_required: false,
  },
];

const choiceRequired = () =>
  new Response(
    JSON.stringify({
      success: false,
      error: {
        code: 'ACCOUNT_CHOICE_REQUIRED',
        message: 'You can use more than one HubSpot account. Say which one with account_ref.',
        details: { app: 'hubspot', options: OPTIONS },
      },
    }),
    { status: 409, headers: { 'Content-Type': 'application/json' } },
  );

const RUN = {
  run_id: 'run-1',
  action_key: 'hubspot:crm.aggregate',
  status: 'succeeded',
  created_at: new Date().toISOString(),
  result: { object: 'deals', metric: 'count', value: 42 },
  method: {
    filters: [],
    records_scanned: 42,
    complete: true,
    identity: { provider: 'hubspot', kind: 'workspace', ref: 'channel:7f21' },
  },
  credits_charged: 20,
};
const RUN_ARGS = { action_key: 'hubspot:crm.aggregate', inputs: { object: 'deals', metric: 'count' } };
const QUERY_ARGS = { object_type: 'deals', scope: 'integration', provider: 'hubspot', limit: 5 };
const QUERY_BODY = { ...QUERY_ARGS, page: 1 };

const auth: ResolvedClientAuth = {
  authMode: 'oauth_bearer',
  clientOptions: {},
  oauth: {
    scopes: ['mcp:access'],
    resourceUrl: 'https://mcp.example.test/mcp',
    resourceMetadataUrl: '',
    authorizationServerUrl: '',
  },
};

/** Calls a tool through a real MCP client that may declare form elicitation and answer it. */
const callTool = async ({
  name,
  args,
  responses,
  answer,
}: {
  name: string;
  args: Record<string, unknown>;
  responses: Response[];
  answer?: ElicitResult;
}) => {
  const requests: V2Request[] = [];
  const server = await newMcpServer({ toolProfile: 'hosted' });
  await initMcpServer({
    server,
    toolProfile: 'hosted',
    auth,
    clientOptions: {
      apiKey: 'test-only',
      baseURL: 'http://localhost:5000/',
      maxRetries: 0,
      fetch: async (url, init) => {
        // The call log is fire-and-forget audit, not part of the tool's requests.
        if (String(url).endsWith('/mcp/tool-call-log')) return envelope({});
        requests.push({
          method: String(init?.method ?? 'GET').toUpperCase(),
          url: String(url),
          ...(init?.body ? { body: JSON.parse(String(init.body)) } : undefined),
        });
        return responses[requests.length - 1] ?? envelope({});
      },
    },
  });
  const client = new Client(
    { name: 'access-control-test', version: '1.0.0' },
    { capabilities: answer ? { elicitation: { form: {} } } : {} },
  );
  const asked: unknown[] = [];
  if (answer) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params);
      return answer;
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { requests, result, asked };
  } finally {
    await client.close();
    await server.close();
  }
};

describe('choosing an integration account', () => {
  beforeAll(() => configureLogger({ level: 'error', pretty: false }));

  // The bug: a client that can ask the person gets a refusal instead of the question, the chosen
  // account or "remember" is not sent, or the question offers something other than the accounts.
  it('asks a client with form elicitation and runs again with the chosen account', async () => {
    const { requests, result, asked } = await callTool({
      name: 'run_read_action',
      args: RUN_ARGS,
      responses: [session(), choiceRequired(), envelope(RUN)],
      answer: { action: 'accept', content: { account_ref: 'channel:7f21', remember: true } },
    });

    expect(asked).toEqual([
      expect.objectContaining({
        mode: 'form',
        requestedSchema: expect.objectContaining({
          properties: expect.objectContaining({
            account_ref: expect.objectContaining({ enum: ['personal:0b6c', 'channel:7f21'] }),
            remember: expect.objectContaining({ type: 'boolean' }),
          }),
        }),
      }),
    ]);
    expect(requests).toEqual([
      { method: 'GET', url: `${API}/auth/session` },
      { method: 'POST', url: `${API}/read-actions/run`, body: RUN_ARGS },
      {
        method: 'POST',
        url: `${API}/read-actions/run`,
        body: { ...RUN_ARGS, account_ref: 'channel:7f21', remember: true },
      },
    ]);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ run_id: 'run-1', value: 42 });
    expect(JSON.stringify(result.content)).toContain("the workspace's account");
  });

  // The bug: a live read's choice is lost, or "remember" is dropped because the records routes take
  // no remember field.
  it('runs a live record read again with the chosen account and saves it when asked', async () => {
    const { requests, result } = await callTool({
      name: 'query_records',
      args: QUERY_ARGS,
      responses: [
        choiceRequired(),
        envelope({ channel_id: '7f21', channel_name: 'Acme HubSpot', data: [{ id: 'd-1' }] }),
        session(),
        envelope({ app: 'hubspot', ref: 'channel:7f21' }),
      ],
      answer: { action: 'accept', content: { account_ref: 'channel:7f21', remember: true } },
    });

    expect(requests).toEqual([
      { method: 'POST', url: `${API}/records/query`, body: QUERY_BODY },
      { method: 'POST', url: `${API}/records/query`, body: { ...QUERY_BODY, account_ref: 'channel:7f21' } },
      { method: 'GET', url: `${API}/auth/session` },
      { method: 'PUT', url: `${API}/me/integration-access/choices/hubspot`, body: { ref: 'channel:7f21' } },
    ]);
    expect(result.structuredContent).toMatchObject({
      account_ref: 'channel:7f21',
      channel_name: 'Acme HubSpot',
    });
  });

  // The bug: a declined question runs the Action anyway, or reads as a failure worth retrying; a
  // client that cannot be asked gets no accounts to name, so the model picks one or invents a ref.
  it.each([
    [
      'a declined question',
      { action: 'decline' } as ElicitResult,
      { status: 'not_run', reason: 'declined' },
      'Do not pick an account for them',
    ],
    [
      'a client without elicitation',
      undefined,
      {
        code: 'ACCOUNT_CHOICE_REQUIRED',
        options: [
          { ref: 'personal:0b6c', label: 'taro@acme.example', kind: 'personal' },
          { ref: 'channel:7f21', label: 'Acme HubSpot', kind: 'workspace' },
        ],
      },
      'call run_read_action again with account_ref',
    ],
  ])('runs nothing on %s', async (_name, answer, structured, text) => {
    const { requests, result } = await callTool({
      name: 'run_read_action',
      args: RUN_ARGS,
      responses: [session(), choiceRequired()],
      ...(answer ? { answer } : undefined),
    });

    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(result.structuredContent).toMatchObject(structured);
    expect(JSON.stringify(result.content)).toContain(text);
  });
});

describe('request_integration_access', () => {
  describeV2Requests([
    {
      name: "asks the admins with the person's reason, bound to the workspace",
      tool: requestIntegrationAccessTool,
      args: { account_ref: 'channel:7f21', reason: 'I own the Q4 pipeline review.' },
      responses: [
        { current_workspace: { id: 'ws-1', code: '10101010' } },
        { id: 'req-1', status: 'pending' },
      ],
      expectedRequests: [
        { method: 'GET', url: `${API}/auth/session` },
        {
          method: 'POST',
          url: `${API}/me/integration-access/requests`,
          body: { ref: 'channel:7f21', reason: 'I own the Q4 pipeline review.', surface: 'mcp' },
          headers: { 'x-sanka-expected-workspace-id': 'ws-1', 'x-sanka-mcp': 'true' },
        },
      ],
      expectedResult: { request_id: 'req-1', status: 'pending', account_ref: 'channel:7f21' },
    },
  ]);
});
