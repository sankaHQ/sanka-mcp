// Hand-written tools for read Actions: searches and totals in the connected person's HubSpot or
// Salesforce, read with their own login from Personal integrations (so the CRM's own permissions
// decide which rows they see) or with a workspace account an admin granted them, and their own
// Google Calendar and Gmail (sanka-api docs/specs/read-actions/README.md §3, §7). Each completed run
// costs Sanka Credits; listing Actions and reading a run are free. The routes sit outside the
// public developer OpenAPI contract, so the handlers call raw client paths.

import { envelopeData, readApiFailure, sessionWorkspace } from './desk-tools';
import {
  accountAccessHint,
  accountChoiceDeclinedResult,
  accountOptionsOf,
  appName,
  ASK_ADMIN,
  askForAccount,
  connectUrl,
  requestableLines,
  requestableOf,
} from './integration-access-tools';
import { readRecord, readString } from './tool-factories';
import { requireAuthentication } from './tool-auth';
import { asErrorResult, McpRequestContext, McpTool, ToolCallResult } from './types';

type ToolArgs = Record<string, unknown> | undefined;
type JsonRecord = Record<string, unknown>;

const ACTIONS_PATH = '/api/v2/read-actions';
const RUN_PATH = `${ACTIONS_PATH}/run`;
const RUNS_PATH = `${ACTIONS_PATH}/runs`;

export const READ_ACTION_TOOL_NAMES = ['list_read_actions', 'run_read_action', 'get_read_action_run'];

const ACTION_KEY_MAX_LENGTH = 100;
// A returned run created this long before the call began answered an earlier, identical call.
const EARLIER_RUN_MS = 60 * 1000;

const NOTHING_CHARGED = 'Nothing ran and no Sanka Credits were used';
const NO_RETRY = 'Do not repeat the call or split the question to get around it.';

// What the model should do next. Every code here is final for this call: a retry changes nothing.
const ERROR_HINTS: Record<string, string> = {
  READ_ACTION_CREDITS_REQUIRED:
    "The workspace's Sanka Credits ran out (details give the credits required and available). Tell the person a workspace admin can add Sanka Credits; run it again after that.",
  READ_ACTION_TOO_BROAD: `More records match than can be counted completely. Ask the person to narrow the filter (a date range, stage, owner or pipeline) and run again; never estimate the total. ${NO_RETRY}`,
  READ_ACTION_DAILY_LIMIT: `The person reached their daily limit of Sanka Credits for read Actions. Tell them it lifts the next day. ${NO_RETRY}`,
  READ_ACTION_KEY_REUSED:
    'This client_key was already used for a different question. Use a new client_key for a new question.',
  READ_ACTION_INPUT_INVALID:
    "The inputs do not match the Action's input_schema from list_read_actions. Fix what the details name and run again.",
  READ_ACTION_NOT_FOUND:
    'There is no such Action or run for this person: list_read_actions lists the Actions they can run, and only the person who ran a run can read it.',
  READ_ACTION_PROVIDER_ERROR:
    'The CRM refused or failed the request with the message above. Tell the person; if it names a field, fix the filter, otherwise try later.',
  FEATURE_DISABLED:
    "Read Actions are not available in this workspace: a workspace admin can ask Sanka to turn them on. Tell the person so, and do not answer from another tool's data instead.",
  WORKSPACE_CONTEXT_MISMATCH:
    'The connection changed workspace. Check current_workspace, then ask again in the intended workspace.',
};

// No account the person may use: their own login, or a workspace account they can ask an admin for.
const connectRequiredHint = (detailsValue: unknown): string => {
  const details = readRecord(detailsValue) ?? {};
  const app = readString(details['app']);
  const login = app ? `${appName(app)} login` : 'HubSpot, Salesforce or Google login';
  const requestable = requestableLines(details);
  const connect = `connect their own ${login} under Personal integrations in their Sanka account settings (Connect link)`;
  const notConnected = `their own ${login} is not connected (or, for Gmail, has no read access)`;
  return requestable.length > 0 ?
      [
        `The person has no account they may use for this: ${notConnected} and no workspace account is granted to them. Two ways forward: ${connect}, or ${ASK_ADMIN}. Then ask again.`,
        ...requestable,
      ].join('\n')
    : `The person has no account they may use for this: ${notConnected}. Tell them to ${connect}, then ask again.`;
};

const hintFor = (code: string, details: unknown): string | undefined =>
  code === 'READ_ACTION_CONNECT_REQUIRED' ?
    connectRequiredHint(details)
  : ERROR_HINTS[code] ?? accountAccessHint(code, details, { retryTool: 'run_read_action', remember: true });

const records = (value: unknown): JsonRecord[] =>
  (Array.isArray(value) ? value : []).map(readRecord).filter((item): item is JsonRecord => Boolean(item));

const errorResult = (
  code: string,
  message: string,
  lead: string,
  extra: { details?: unknown; status?: number | undefined; ctxID?: string | undefined } = {},
): ToolCallResult => {
  const url = connectUrl(readRecord(extra.details)?.['connect_path']);
  const hint = hintFor(code, extra.details);
  const options = accountOptionsOf(extra.details);
  const requestable = requestableOf(extra.details);
  return {
    content: [
      {
        type: 'text',
        text: `${lead} (${code}): ${message}${hint ? ` ${hint}` : ''}${url ? `\nConnect: ${url}` : ''}`,
      },
    ],
    isError: true,
    structuredContent: {
      ok: false,
      status: 'error',
      status_code: extra.status,
      code,
      message,
      details: extra.details ?? {},
      ...(options.length > 0 ? { options } : undefined),
      ...(requestable.length > 0 ? { requestable } : undefined),
      ...(url ? { connect_url: url } : undefined),
      ctx_id: extra.ctxID,
      retryable: false,
    },
  };
};

// The read-Action codes are answered whatever their status (a provider error is a 502); any other
// 4xx with a code changes nothing; everything else is left to the server's error handling.
const apiErrorResult = (error: unknown, lead: string): ToolCallResult | undefined => {
  const failure = readApiFailure(error);
  if (!failure) return undefined;
  if (!hintFor(failure.code, failure.details) && (failure.status === undefined || failure.status >= 500)) {
    return undefined;
  }
  return errorResult(failure.code, failure.message, lead, failure);
};

const withApiErrors =
  (
    title: string,
    lead: string,
    run: (reqContext: McpRequestContext, args: ToolArgs) => Promise<ToolCallResult>,
  ) =>
  async ({
    reqContext,
    args,
  }: {
    reqContext: McpRequestContext;
    args: ToolArgs;
  }): Promise<ToolCallResult> => {
    const authError = requireAuthentication({ reqContext, toolTitle: title });
    if (authError) return authError;
    try {
      return await run(reqContext, args);
    } catch (error) {
      const result = apiErrorResult(error, lead);
      if (result) return result;
      throw error;
    }
  };

// Which account a run read with: the person's own login, or a workspace account (its rows are
// everything that connection sees, not filtered by the person's own permissions).
const identityLabel = (identity: JsonRecord | undefined): string | undefined => {
  const provider = readString(identity?.['provider']);
  const name = [provider ? appName(provider) : undefined, readString(identity?.['account'])]
    .filter(Boolean)
    .join(' ');
  const ref = readString(identity?.['ref']);
  const account = [name, ref ? `(${ref})` : undefined].filter(Boolean).join(' ');
  if (!account) return undefined;
  return readString(identity?.['kind']) === 'workspace' ?
      `the workspace's account ${account}`
    : `the person's own login ${account}`;
};

const accountSentence = (method: JsonRecord): string => {
  const identity = readRecord(method['identity']);
  const label = identityLabel(identity);
  if (readString(identity?.['kind']) === 'workspace') {
    return `Give the method (filters, records scanned) with any number, and name the account it read: ${
      label ?? "the workspace's account"
    }. Its rows are everything that connection can see, not only what the person's own login would show.`;
  }
  return `Give the method (filters, records scanned) with any number, and name the account it read: ${
    label ?? "the person's own login"
  }; these are the rows that login can see.`;
};

const methodLine = (method: JsonRecord): string => {
  const identity = identityLabel(readRecord(method['identity']));
  return [
    `Method: filters ${JSON.stringify(method['filters'] ?? [])}`,
    `records scanned ${String(method['records_scanned'] ?? '?')}`,
    `complete ${String(method['complete'] ?? '?')}`,
    ...(readString(method['as_of']) ? [`as of ${readString(method['as_of'])}`] : []),
    ...(readString(method['currency']) ? [`currency ${readString(method['currency'])}`] : []),
    ...(identity ? [`read with ${identity}`] : []),
  ].join(' · ');
};

const resultLine = (result: JsonRecord): string => {
  const object = readString(result['object']) ?? 'records';
  const groups = records(result['groups']);
  if (groups.length > 0) return `${groups.length} groups of ${object}.`;
  if (typeof result['value'] === 'number') {
    const metric = [readString(result['metric']), readString(result['field'])].filter(Boolean).join(' of ');
    return `${metric || 'Value'} over ${object}: ${result['value']}.`;
  }
  const rows = records(result['rows']);
  const total = typeof result['total'] === 'number' ? `, ${result['total']} match in all` : '';
  const more = result['more'] === true ? '; more match than were returned' : '';
  return `${rows.length} ${object} returned${total}${more}.`;
};

// The run's result keys at the top level: `result` is the normalizer's own summary key.
const runContent = (run: JsonRecord): JsonRecord => {
  const result = readRecord(run['result']) ?? {};
  return {
    run_id: run['run_id'],
    action_key: run['action_key'],
    status: run['status'],
    created_at: run['created_at'],
    finished_at: run['finished_at'],
    credits_charged: run['credits_charged'],
    ...result,
    method: run['method'],
  };
};

const runResult = (
  run: JsonRecord,
  options: { failedIsError: boolean; startedAt?: number },
): ToolCallResult => {
  const actionKey = readString(run['action_key']) ?? 'The read Action';
  const runID = readString(run['run_id']);
  const status = readString(run['status']) ?? '';
  const failure = readRecord(run['error']);
  if (status === 'failed' || failure) {
    const code = readString(failure?.['code']) ?? 'READ_ACTION_FAILED';
    const result = errorResult(
      code,
      readString(failure?.['message']) ?? 'The run failed.',
      `${actionKey} failed and no Sanka Credits were used`,
      { details: failure?.['details'] },
    );
    const structured = { ...runContent(run), ...readRecord(result.structuredContent) };
    return options.failedIsError ?
        { ...result, structuredContent: structured }
      : { content: result.content, structuredContent: structured };
  }
  const content = runContent(run);
  if (status === 'running') {
    const message = `${actionKey} is still running. Read it with get_read_action_run (run_id "${
      runID ?? '?'
    }"); do not run it again.`;
    return {
      content: [{ type: 'text', text: message }],
      structuredContent: { ok: true, ...content, message },
    };
  }
  const result = readRecord(run['result']) ?? {};
  const method = readRecord(run['method']) ?? {};
  const createdAt = Date.parse(readString(run['created_at']) ?? '');
  const earlier =
    options.startedAt !== undefined && createdAt < options.startedAt - EARLIER_RUN_MS ?
      `This is the earlier run of the same question, from ${readString(
        run['created_at'],
      )}; nothing was charged for this call. To read the CRM again now, call run_read_action again without that client_key.`
    : undefined;
  const message = [
    `${actionKey}: ${resultLine(result)}`,
    ...(earlier ? [earlier] : []),
    ...(method['complete'] === false ?
      [
        'The result is INCOMPLETE (method.complete is false): never give its numbers as complete totals; say they are partial or ask the person to narrow the filter.',
      ]
    : []),
    methodLine(method),
    `Sanka Credits charged${earlier ? ' when it first ran' : ''}: ${String(run['credits_charged'] ?? 0)}.`,
    accountSentence(method),
    `Result: ${JSON.stringify(result)}`,
  ].join('\n');
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { ok: true, ...content, ...(earlier ? { reused: true } : undefined), message },
  };
};

const actionLine = (action: JsonRecord): string => {
  const connection = readRecord(action['connection']);
  const schema = readRecord(action['input_schema']);
  const required = new Set(
    (Array.isArray(schema?.['required']) ? schema['required'] : []).filter(
      (name): name is string => typeof name === 'string',
    ),
  );
  const inputs = Object.keys(readRecord(schema?.['properties']) ?? {}).map((name) =>
    required.has(name) ? `${name}*` : name,
  );
  const account = readString(connection?.['account_label']);
  const url = connectUrl(connection?.['connect_path']);
  const accounts = records(action['accounts']);
  const defaultRef = readString(action['default_ref']);
  const identity = readString(action['identity']);
  return [
    `- ${readString(action['key']) ?? '?'}: ${readString(action['title']) ?? ''}`,
    `${String(action['credits'] ?? '?')} Sanka Credits a run`,
    connection?.['connected'] === true ?
      `own login connected${account ? ` as ${account}` : ''}`
    : `own login not connected${url ? `: connect at ${url}` : ''}`,
    ...(identity ? [`reads ${IDENTITY_LABELS[identity] ?? identity}`] : []),
    ...(accounts.length > 0 ?
      [
        `accounts: ${accounts.map((item) => accountLabel(item, defaultRef)).join('; ')}${
          accounts.length > 1 && !defaultRef ? ' (several and no default: ask the person which one)' : ''
        }`,
      ]
    : []),
    ...(inputs.length > 0 ? [`inputs: ${inputs.join(', ')}`] : []),
  ].join(' · ');
};

const IDENTITY_LABELS: Record<string, string> = {
  personal: "the person's own login only",
  either: "the person's own login or a workspace account granted to them",
};

// One account an Action can read with, as the person would name it, with its ref for account_ref.
const accountLabel = (account: JsonRecord, defaultRef: string | undefined): string => {
  const ref = readString(account['ref']) ?? '?';
  const via = readRecord(account['via']);
  const viaKind = readString(via?.['kind']);
  const viaName = readString(via?.['name']);
  return `"${readString(account['label']) ?? ref}" [${[
    readString(account['kind']) === 'personal' ? 'own login' : "workspace's account",
    `account_ref ${ref}`,
    ...(viaKind && viaKind !== 'personal' ?
      [`via ${viaKind.replace(/_/g, ' ')}${viaName ? ` ${viaName}` : ''}`]
    : []),
    ...(account['approval_required'] === true ? ['needs an approver, so it cannot run here'] : []),
    ...(ref === defaultRef ? ['used by default'] : []),
  ].join(', ')}]`;
};

const ACTION_KEY_SCHEMA = {
  type: 'string',
  minLength: 1,
  maxLength: ACTION_KEY_MAX_LENGTH,
  description: 'The Action key from list_read_actions, such as hubspot:crm.aggregate.',
};

const RUN_PROPERTIES = {
  run_id: { type: 'string' },
  action_key: { type: 'string' },
  status: { type: 'string', description: 'running, succeeded or failed.' },
  object: { type: 'string' },
  rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
  total: { type: 'integer' },
  more: { type: 'boolean' },
  groups: { type: 'array', items: { type: 'object', additionalProperties: true } },
  value: { type: 'number' },
  method: {
    type: 'object',
    additionalProperties: true,
    description:
      'How it was produced: filters, query_sent, records_scanned, complete, as_of, currency, identity.',
  },
  credits_charged: { type: 'number' },
  client_key: { type: 'string', description: 'The idempotency key sent; reuse it to retry this run.' },
  reused: {
    type: 'boolean',
    description: 'The run was an earlier identical one; nothing was charged again.',
  },
  message: { type: 'string' },
};

const RUN_OUTPUT_SCHEMA = { type: 'object' as const, additionalProperties: true, properties: RUN_PROPERTIES };

const defineReadActionTool = (definition: {
  name: string;
  title: string;
  description: string;
  operation: 'read' | 'write';
  failureLead: string;
  httpMethod: 'get' | 'post';
  httpPath: string;
  operationId: string;
  inputSchema: McpTool['tool']['inputSchema'];
  outputSchema: McpTool['tool']['outputSchema'];
  run: (reqContext: McpRequestContext, args: ToolArgs) => Promise<ToolCallResult>;
}): McpTool => ({
  metadata: {
    resource: 'read_actions',
    operation: definition.operation,
    tags: ['read_actions', 'hubspot', 'salesforce'],
    httpMethod: definition.httpMethod,
    httpPath: definition.httpPath,
    operationId: definition.operationId,
  },
  tool: {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    inputSchema: definition.inputSchema,
    outputSchema: definition.outputSchema,
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: definition.title,
      readOnlyHint: definition.operation === 'read',
      destructiveHint: false,
      // A run is idempotent by its client_key: the same key returns the first run.
      idempotentHint: true,
      // A run reads the person's CRM; the other two read Sanka.
      openWorldHint: definition.operation === 'write',
    },
  },
  handler: withApiErrors(definition.title, definition.failureLead, definition.run),
});

export const listReadActionsTool = defineReadActionTool({
  name: 'list_read_actions',
  title: "List read Actions for the person's own CRM, calendar and mail",
  description:
    "List the read Actions the connected person can run on their HubSpot, Salesforce, Google Calendar and Gmail: CRM searches, lookups, totals (grouped by stage, owner or month), pipeline and win rate; their calendar's events and hours in meetings; Gmail searches (headers only). Each has its key, what it does, its price in Sanka Credits a run, the JSON Schema of its inputs, whether the person's own login is connected (with the connect link when it is not), and the accounts it can read with: the person's own logins and, for HubSpot and Salesforce, workspace accounts an admin granted them, each with its ref (account_ref), label and kind, and default_ref when one is used without asking. Free. Use it before run_read_action. Sanka's own records keep query_records and aggregate_records.",
  operation: 'read',
  failureLead: 'Could not list read Actions',
  httpMethod: 'get',
  httpPath: ACTIONS_PATH,
  operationId: 'list_read_actions_api_v2_read_actions_get',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      actions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            key: { type: 'string' },
            system: { type: 'string' },
            kind: { type: 'string' },
            title: { type: 'string' },
            credits: { type: 'number', description: 'Sanka Credits a completed run costs.' },
            input_schema: { type: 'object', additionalProperties: true },
            connection: { type: 'object', additionalProperties: true },
            connect_url: { type: 'string', description: 'Where the person connects their own login.' },
            identity: {
              type: 'string',
              description:
                'personal: only their own login; either: their own login or a workspace account granted to them.',
            },
            accounts: {
              type: 'array',
              description:
                'The accounts the person may run it with: ref (pass as account_ref), label, kind (personal or workspace), via, level, approval_required.',
              items: { type: 'object', additionalProperties: true },
            },
            default_ref: {
              type: 'string',
              description: 'The account a run without account_ref uses: the only one, or the saved choice.',
            },
          },
        },
      },
      message: { type: 'string' },
    },
  },
  run: async (reqContext) => {
    const data = envelopeData(await reqContext.client.get(ACTIONS_PATH));
    const actions = records(data['actions']).map((action) => {
      const url = connectUrl(readRecord(action['connection'])?.['connect_path']);
      return url ? { ...action, connect_url: url } : action;
    });
    const message =
      actions.length > 0 ?
        [
          `${actions.length} read Actions on the person's own CRM, calendar and mail (* = required input):`,
          ...actions.map(actionLine),
          'Each completed run costs the credits shown: tell the person the price the first time in a conversation. Run one with run_read_action; for one with no account, give the person its connect link. When an Action has several accounts and none is used by default, ask the person which one (by label; "my own" means their own login) and pass its account_ref; never pick for them or invent a ref.',
        ].join('\n')
      : 'No read Actions are available to this person here.';
    return {
      content: [{ type: 'text', text: message }],
      structuredContent: { ...data, actions, message },
    };
  },
});

export const runReadActionTool = defineReadActionTool({
  name: 'run_read_action',
  title: "Run a read Action on the person's own CRM, calendar or mail",
  description:
    "Run a read Action from list_read_actions on the connected person's HubSpot, Salesforce, Google Calendar or Gmail: with their own login, so that system's permissions decide what they see, or, for HubSpot and Salesforce, with a workspace account an admin granted them. Pass its action_key and inputs matching its input_schema, and account_ref when the person chose an account (a ref from the Action's accounts; never invent one). When they can use several and named none, Sanka returns ACCOUNT_CHOICE_REQUIRED with the accounts (nothing runs): ask the person by label, never pick, then call again with account_ref. Each completed run costs the Action's Sanka Credits, an empty result too; refusals and failures cost nothing. Tell the person the price the first time in a conversation. The result carries method (filters, the query sent, records scanned, complete, as_of, and the account it read): give it with any number, name the account, and never present a total as complete when method.complete is false. READ_ACTION_CONNECT_REQUIRED or ACCESS_REQUIRED: give the connect link, or offer request_integration_access for a listed account if the person wants it. READ_ACTION_CREDITS_REQUIRED: the Sanka Credits ran out and a workspace admin can add them. READ_ACTION_TOO_BROAD: ask the person to narrow the filter, never estimate. Leave client_key out for a new question; pass the same client_key only to retry a call whose answer you did not get. A refused or failed run can be run again once the person fixes the cause (connects, credits added). Never loop or split a question to get around a limit.",
  operation: 'write',
  failureLead: NOTHING_CHARGED,
  httpMethod: 'post',
  httpPath: RUN_PATH,
  operationId: 'run_read_action_api_v2_read_actions_run_post',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['action_key', 'inputs'],
    properties: {
      action_key: ACTION_KEY_SCHEMA,
      inputs: {
        type: 'object',
        additionalProperties: true,
        description: "The Action's inputs, matching its input_schema from list_read_actions.",
      },
      client_key: {
        type: 'string',
        minLength: 8,
        maxLength: 100,
        description:
          'Idempotency key. A retry with the same key and inputs returns the first run without charging again. Leave it out for a new question: Sanka then treats only identical requests within the same minute as one run, so asking again later reads the CRM again.',
      },
      account_ref: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description:
          "The account to read with: a ref from the Action's accounts in list_read_actions, or from the options of ACCOUNT_CHOICE_REQUIRED, as the person chose it. Leave it out to use the only account or the person's saved choice. Never invent one.",
      },
      remember: {
        type: 'boolean',
        description:
          'With account_ref: save it as the account Sanka uses for this app next time, when the person asked for that.',
      },
    },
  },
  outputSchema: RUN_OUTPUT_SCHEMA,
  run: async (reqContext, args) => {
    const startedAt = Date.now();
    const actionKey = readString(args?.['action_key']);
    const inputs = readRecord(args?.['inputs']);
    if (!actionKey || !inputs) {
      return asErrorResult(
        `\`action_key\` and \`inputs\` are required: pick the Action from list_read_actions. ${NOTHING_CHARGED}.`,
      );
    }
    const clientKey = readString(args?.['client_key']);
    const accountRef = readString(args?.['account_ref']);
    // A run spends Sanka Credits, so it names its workspace: the API refuses a mismatch.
    const workspace = await sessionWorkspace(reqContext);
    if (!workspace.id) {
      return asErrorResult(
        `No Sanka workspace is selected for this connection. ${NOTHING_CHARGED}. Pick one with list_workspaces and switch_workspace, then ask again.`,
      );
    }
    const workspaceID = workspace.id;
    const post = async (ref: string | undefined, remember: boolean) =>
      envelopeData(
        await reqContext.client.post(RUN_PATH, {
          body: {
            action_key: actionKey,
            inputs,
            ...(clientKey ? { client_key: clientKey } : {}),
            ...(ref ? { account_ref: ref } : {}),
            ...(ref && remember ? { remember: true } : {}),
          },
          headers: { 'X-Sanka-MCP': 'true', 'X-Sanka-Expected-Workspace-ID': workspaceID },
          maxRetries: 0,
        }),
      );
    let run: JsonRecord;
    try {
      run = await post(accountRef, args?.['remember'] === true);
    } catch (error) {
      // Several accounts and none named: ask the person where the client can be asked (only on a
      // connection that keeps its session; see integration-access-tools.ts), else return the options.
      const failure = readApiFailure(error);
      if (accountRef || failure?.code !== 'ACCOUNT_CHOICE_REQUIRED') throw error;
      const choice = await askForAccount(reqContext, {
        details: failure.details,
        purpose: `for ${actionKey}`,
      });
      if (!choice) throw error;
      if (choice.action !== 'accept') return accountChoiceDeclinedResult(choice, failure.details, true);
      run = await post(choice.ref, choice.remember);
    }
    const result = runResult(run, { failedIsError: true, startedAt });
    return {
      ...result,
      structuredContent: {
        ...readRecord(result.structuredContent),
        ...(clientKey ? { client_key: clientKey } : {}),
      },
    };
  },
});

export const getReadActionRunTool = defineReadActionTool({
  name: 'get_read_action_run',
  title: 'Get a read Action run',
  description:
    'Read a run started with run_read_action by its run_id: its status, result and method. Free. Only the person who ran it can read it, for 30 days. The result is what the CRM showed at method.as_of; to read the CRM again, call run_read_action again. Never present a total as complete when method.complete is false.',
  operation: 'read',
  failureLead: 'Could not read this run',
  httpMethod: 'get',
  httpPath: `${RUNS_PATH}/{run_id}`,
  operationId: 'get_read_action_run_api_v2_read_actions_runs__run_id__get',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['run_id'],
    properties: { run_id: { type: 'string', minLength: 1, description: 'The run_id from run_read_action.' } },
  },
  outputSchema: RUN_OUTPUT_SCHEMA,
  run: async (reqContext, args) => {
    const runID = readString(args?.['run_id']);
    if (!runID) return asErrorResult('`run_id` is required.');
    const run = envelopeData(await reqContext.client.get(`${RUNS_PATH}/${encodeURIComponent(runID)}`));
    return runResult(run, { failedIsError: false });
  },
});

export const readActionTools: McpTool[] = [listReadActionsTool, runReadActionTool, getReadActionRunTool];
