import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import type { ResolvedClientAuth } from '../../packages/mcp-server/src/auth';
import { requestIntegrationAccessTool } from '../../packages/mcp-server/src/integration-access-tools';
import { configureLogger } from '../../packages/mcp-server/src/logger';
import { initMcpServer, newMcpServer } from '../../packages/mcp-server/src/server';
import { describeV2Requests, envelope, type V2Request } from './crm/helpers';

// Test intent: when a person can use several integration accounts and named none, a client that
// declared form elicitation is asked and the read Action, live record read or integration write is
// sent again with the chosen account (the run keeping its workspace binding, a record read or write
// sending channel_id too, and a remembered choice saved in the workspace read before the call); a
// declined question or an answer outside the offered accounts runs nothing more, and a client that
// cannot be asked gets the accounts back; request_integration_access sends the person's own reason
// to the member route.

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
  answer?: ElicitResult | undefined;
}) => {
  const requests: V2Request[] = [];
  const queue = [...responses];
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
        const bound = new Headers(init?.headers).get('x-sanka-expected-workspace-id');
        requests.push({
          method: String(init?.method ?? 'GET').toUpperCase(),
          url: String(url),
          ...(init?.body ? { body: JSON.parse(String(init.body)) } : undefined),
          ...(bound ? { headers: { 'x-sanka-expected-workspace-id': bound } } : undefined),
        });
        // The session is read where the tool needs its workspace; every other request is answered
        // in order.
        if (String(url).endsWith('/auth/session')) return session();
        return queue.shift() ?? envelope({});
      },
    },
  });
  const client = new Client(
    { name: 'access-control-test', version: '1.0.0' },
    { capabilities: answer ? { elicitation: { form: {} } } : {} },
  );
  if (answer) client.setRequestHandler(ElicitRequestSchema, async () => answer);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { requests, result };
  } finally {
    await client.close();
    await server.close();
  }
};

const BOUND = { 'x-sanka-expected-workspace-id': 'ws-1' };
const SESSION_READ = { method: 'GET', url: `${API}/auth/session` };
const RUN_POST = { method: 'POST', url: `${API}/read-actions/run`, headers: BOUND };
const QUERY = `${API}/records/query`;
const UPDATE_ARGS = { company_id: 'c-1', target: 'integration', provider: 'hubspot', name: 'Acme' };
const UPDATE_BODY = { name: 'Acme', provider: 'hubspot', target: 'integration' };
const CHANNEL_READ = { channel_id: '7f21', channel_name: 'Acme HubSpot' };
const accept = (remember: boolean): ElicitResult => ({
  action: 'accept',
  content: { account_ref: 'channel:7f21', remember },
});

describe('choosing an integration account', () => {
  beforeAll(() => configureLogger({ level: 'error', pretty: false }));

  // The bug: a client that can be asked gets a refusal instead of the question; the chosen account
  // or "remember" is not sent, the retried run loses its workspace binding, a record read or write
  // sends no channel_id (all production reads before Access Control), the choice is saved in
  // another workspace, or the answer names an account the API did not report.
  it.each([
    {
      name: 'run_read_action',
      args: RUN_ARGS,
      responses: () => [choiceRequired(), envelope(RUN)],
      answer: accept(true),
      expectedRequests: [
        SESSION_READ,
        { ...RUN_POST, body: RUN_ARGS },
        { ...RUN_POST, body: { ...RUN_ARGS, account_ref: 'channel:7f21', remember: true } },
      ],
      structured: { run_id: 'run-1', value: 42 },
    },
    {
      name: 'query_records',
      args: QUERY_ARGS,
      responses: () => [
        choiceRequired(),
        envelope({ ...CHANNEL_READ, data: [{ id: 'd-1' }] }),
        envelope({ app: 'hubspot', ref: 'channel:7f21' }),
      ],
      answer: accept(true),
      expectedRequests: [
        SESSION_READ,
        { method: 'POST', url: QUERY, body: QUERY_BODY },
        {
          method: 'POST',
          url: QUERY,
          body: { ...QUERY_BODY, account_ref: 'channel:7f21', channel_id: '7f21' },
        },
        {
          method: 'PUT',
          url: `${API}/me/integration-access/choices/hubspot`,
          body: { ref: 'channel:7f21' },
          headers: BOUND,
        },
      ],
      structured: { account_ref: 'channel:7f21', channel_name: 'Acme HubSpot' },
    },
    {
      name: 'update_company',
      args: UPDATE_ARGS,
      responses: () => [choiceRequired(), envelope({ ...CHANNEL_READ, external_id: 'hs-9' })],
      answer: accept(false),
      expectedRequests: [
        SESSION_READ,
        { method: 'PATCH', url: `${API}/companies/c-1`, body: UPDATE_BODY },
        { method: 'PATCH', url: `${API}/companies/c-1`, body: { ...UPDATE_BODY, channel_id: '7f21' } },
      ],
      structured: { account_ref: 'channel:7f21' },
    },
  ])('$name asks a client with form elicitation and runs again with the chosen account', async (row) => {
    const { requests, result } = await callTool({ ...row, responses: row.responses() });

    expect(requests).toEqual(row.expectedRequests);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject(row.structured);
  });

  const OFFERED = {
    code: 'ACCOUNT_CHOICE_REQUIRED',
    options: [
      { ref: 'personal:0b6c', label: 'taro@acme.example', kind: 'personal' },
      { ref: 'channel:7f21', label: 'Acme HubSpot', kind: 'workspace' },
    ],
  };

  // The bug: a declined question runs anyway; an answer outside the offered accounts is sent to the
  // API; a client that cannot be asked gets no accounts to name, so the model picks or invents one.
  it.each([
    [
      'run_read_action',
      'a declined question',
      RUN_ARGS,
      { action: 'decline' } as ElicitResult,
      {
        status: 'not_run',
        reason: 'declined',
      },
    ],
    [
      'run_read_action',
      'an answer outside the offered accounts',
      RUN_ARGS,
      {
        action: 'accept',
        content: { account_ref: 'channel:invented', remember: false },
      } as ElicitResult,
      OFFERED,
    ],
    ['run_read_action', 'a client that cannot be asked', RUN_ARGS, undefined, OFFERED],
    ['query_records', 'a client that cannot be asked', QUERY_ARGS, undefined, OFFERED],
    ['list_deals', 'a client that cannot be asked', QUERY_ARGS, undefined, OFFERED],
  ])('%s runs nothing more on %s', async (name, _case, args, answer, structured) => {
    const { requests, result } = await callTool({
      name,
      args,
      responses: [choiceRequired(), choiceRequired()],
      answer,
    });

    expect(requests.filter((request) => request.method !== 'GET')).toHaveLength(1);
    expect(result.structuredContent).toMatchObject(structured);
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
