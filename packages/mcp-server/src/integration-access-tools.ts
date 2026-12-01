// Access Control for the workspace's integration accounts (sanka-api
// docs/specs/integration-access/README.md; contract: umbrella plan/access-control/contract.md).
// Read Actions and live integration records name the account they read with (`account_ref`). When
// the person can use several and named none, the API answers 409 ACCOUNT_CHOICE_REQUIRED: a client
// that declared form elicitation is asked here, and any other gets the options back to ask the
// person in the conversation. Nothing runs or is charged on any of these refusals.

import { ApiFailure, envelopeData, readApiFailure, sessionWorkspace } from './desk-tools';
import { appPathUrl } from './record-url-enrichment';
import { readRecord, readString } from './tool-factories';
import { requireAuthentication } from './tool-auth';
import { asErrorResult, McpRequestContext, McpTool, ToolCallResult } from './types';

type JsonRecord = Record<string, unknown>;

const REQUESTS_PATH = '/api/v2/me/integration-access/requests';
const CHOICES_PATH = '/api/v2/me/integration-access/choices';

export const REQUEST_INTEGRATION_ACCESS_TOOL_NAME = 'request_integration_access';

/** The Access Control codes a live read can answer before anything runs. */
export const ACCOUNT_ACCESS_CODES = new Set([
  'ACCOUNT_CHOICE_REQUIRED',
  'ACCOUNT_NOT_ALLOWED',
  'ACCESS_REQUIRED',
]);

const APP_NAMES: Record<string, string> = {
  hubspot: 'HubSpot',
  salesforce: 'Salesforce',
  gmail: 'Gmail',
  google_calendar: 'Google Calendar',
  google_drive: 'Google Drive',
  freee: 'freee',
  moneyforward: 'Money Forward',
};

export const appName = (app: string | undefined): string => (app && APP_NAMES[app]) ?? app ?? 'integration';

// The app link for a connect path the API gives, such as /10101010/account/integrations.
export const connectUrl = (value: unknown): string | undefined => {
  const path = readString(value);
  if (!path) return undefined;
  if (/^https:\/\//.test(path)) return path;
  return path.startsWith('/') ? appPathUrl(path) : undefined;
};

export type AccountOption = {
  ref: string;
  label: string;
  kind: string;
  approval_required: boolean;
};

const optionList = (value: unknown): AccountOption[] =>
  (Array.isArray(value) ? value : []).flatMap((item) => {
    const option = readRecord(item);
    const ref = readString(option?.['ref']);
    if (!option || !ref) return [];
    return [
      {
        ref,
        label: readString(option['label']) ?? ref,
        kind: readString(option['kind']) ?? 'workspace',
        approval_required: option['approval_required'] === true,
      },
    ];
  });

const kindLabel = (kind: string): string =>
  kind === 'personal' ? "the person's own login" : "the workspace's account";

const optionLine = (option: AccountOption): string =>
  `- "${option.label}" (${kindLabel(option.kind)}): account_ref "${option.ref}"${
    option.approval_required ? '; needs an approver, so a live read cannot use it' : ''
  }`;

export const requestableLines = (details: JsonRecord): string[] =>
  optionList(details['requestable']).map((item) => `- "${item.label}": account_ref "${item.ref}"`);

export const ASK_ADMIN =
  "ask a workspace admin for one of the workspace's accounts below with request_integration_access, only if the person wants that and with the reason they give";

/**
 * What the model should do next for an Access Control refusal, with the accounts it may name.
 * `retryTool` is the tool to call again; `remember` says whether it takes `remember`.
 */
export const accountAccessHint = (
  code: string,
  detailsValue: unknown,
  { retryTool, remember }: { retryTool: string; remember: boolean },
): string | undefined => {
  const details = readRecord(detailsValue) ?? {};
  const app = appName(readString(details['app']));
  const options = optionList(details['options']);
  const requestable = requestableLines(details);
  const reason = readString(details['reason']);
  switch (code) {
    case 'ACCOUNT_CHOICE_REQUIRED':
      return [
        `The person can use more than one ${app} account. Ask them which one, naming the accounts by their labels below; never pick one for them ("my own" means their own login). Then call ${retryTool} again with account_ref set to the chosen account's ref${
          remember ? ', and remember: true if they want it used next time' : ''
        }. Never invent a ref.`,
        ...options.map(optionLine),
      ].join('\n');
    case 'ACCOUNT_NOT_ALLOWED':
      return [
        `That account_ref is not one this person can use for ${app}. Never invent or guess a ref: use one listed here, or ask the person which account they mean.`,
        ...options.map(optionLine),
      ].join('\n');
    case 'ACCESS_REQUIRED':
      if (reason === 'needs_approval') {
        return [
          `This ${app} account needs an approver before it can be used, and a live read cannot wait for one: an approver must allow this person to use it. If the person wants that, they can ask a workspace admin with request_integration_access and the reason they give. Or they can connect their own ${app} login (Connect link).`,
          ...requestable,
        ].join('\n');
      }
      if (reason === 'token_not_allowed') {
        return `This connection's token may not read the workspace's ${app} accounts (only a workspace admin's may). Tell the person to reconnect Sanka in their AI client, or ask a workspace admin.`;
      }
      return [
        `The person has no ${app} account they may use here. Two ways forward: connect their own ${app} login (Connect link; their own login answers through read Actions, list_read_actions), or ${
          requestable.length > 0 ?
            ASK_ADMIN
          : 'ask a workspace admin for access to one of the workspace accounts'
        }.`,
        ...requestable,
      ].join('\n');
    default:
      return undefined;
  }
};

/** The accounts an Access Control refusal offers, for the tool's structured result. */
export const accountOptionsOf = (details: unknown): AccountOption[] =>
  optionList(readRecord(details)?.['options']);

export type AccountChoice =
  | { action: 'accept'; ref: string; remember: boolean }
  | { action: 'decline' | 'cancel' };

/**
 * Asks the person which account to use, when their client can be asked (form elicitation). The
 * form holds the account labels (their values are refs) and a "remember" box: no secret.
 * Undefined: the client cannot be asked, did not answer, or answered with no listed account.
 */
export const askForAccount = async (
  reqContext: McpRequestContext,
  { details, purpose }: { details: unknown; purpose: string },
): Promise<AccountChoice | undefined> => {
  const options = accountOptionsOf(details);
  if (!reqContext.elicit || options.length === 0) return undefined;
  const app = appName(readString(readRecord(details)?.['app']));
  try {
    const answer = await reqContext.elicit({
      mode: 'form',
      message: `Which ${app} account should Sanka use ${purpose}?`,
      requestedSchema: {
        type: 'object',
        properties: {
          account_ref: {
            type: 'string',
            title: `${app} account`,
            enum: options.map((option) => option.ref),
            enumNames: options.map(
              (option) =>
                `${option.label} (${
                  option.kind === 'personal' ? 'your own login' : "the workspace's account"
                })${option.approval_required ? ', needs an approver' : ''}`,
            ),
          },
          remember: {
            type: 'boolean',
            title: `Use this ${app} account next time`,
            default: false,
          },
        },
        required: ['account_ref'],
      },
    });
    if (answer.action !== 'accept') return { action: answer.action };
    const ref = readString(answer.content?.['account_ref']);
    if (!ref || !options.some((option) => option.ref === ref)) return undefined;
    return { action: 'accept', ref, remember: answer.content?.['remember'] === true };
  } catch {
    return undefined;
  }
};

/** The person declined or closed the question: nothing ran, and the model must not pick for them. */
export const accountChoiceDeclinedResult = (
  choice: { action: 'decline' | 'cancel' },
  details: unknown,
  nothingCharged: boolean,
): ToolCallResult => {
  const app = appName(readString(readRecord(details)?.['app']));
  const message = `The person ${
    choice.action === 'decline' ? 'declined to choose' : 'closed the question without choosing'
  } a ${app} account, so nothing ran${
    nothingCharged ? ' and no Sanka Credits were used' : ''
  }. Do not pick an account for them or run it again unless they ask.`;
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: {
      ok: false,
      status: 'not_run',
      code: 'ACCOUNT_CHOICE_REQUIRED',
      reason: choice.action === 'decline' ? 'declined' : 'cancelled',
      app: readString(readRecord(details)?.['app']),
      message,
    },
  };
};

/** Saves the chosen account for the app (shared across surfaces); false when it was not saved. */
export const rememberAccount = async (
  reqContext: McpRequestContext,
  app: string | undefined,
  ref: string,
  workspaceID: string,
): Promise<boolean> => {
  if (!app) return false;
  try {
    await reqContext.client.put(`${CHOICES_PATH}/${encodeURIComponent(app)}`, {
      body: { ref },
      headers: { 'X-Sanka-MCP': 'true', 'X-Sanka-Expected-Workspace-ID': workspaceID },
      maxRetries: 0,
    });
    return true;
  } catch {
    return false;
  }
};

/** An Access Control refusal as a final tool result: nothing ran, with the accounts to name. */
export const accountAccessErrorResult = (
  failure: ApiFailure,
  { lead, retryTool, remember }: { lead: string; retryTool: string; remember: boolean },
): ToolCallResult => {
  const url = connectUrl(readRecord(failure.details)?.['connect_path']);
  const hint = accountAccessHint(failure.code, failure.details, { retryTool, remember });
  const options = accountOptionsOf(failure.details);
  return {
    content: [
      {
        type: 'text',
        text: `${lead} (${failure.code}): ${failure.message}${hint ? ` ${hint}` : ''}${
          url ? `\nConnect: ${url}` : ''
        }`,
      },
    ],
    isError: true,
    structuredContent: {
      ok: false,
      status: 'error',
      status_code: failure.status,
      code: failure.code,
      message: failure.message,
      details: failure.details ?? {},
      ...(options.length > 0 ? { options } : undefined),
      ...(url ? { connect_url: url } : undefined),
      ctx_id: failure.ctxID,
      retryable: false,
    },
  };
};

/**
 * Posts a live read that names its account. When the person can use several and named none, asks
 * them (form elicitation) and posts again with their choice; otherwise an Access Control refusal
 * comes back as `result`. Any other failure is thrown as before.
 */
export const postWithAccountChoice = async (
  reqContext: McpRequestContext,
  {
    path,
    body,
    purpose,
    lead,
    retryTool,
  }: { path: string; body: JsonRecord; purpose: string; lead: string; retryTool: string },
): Promise<
  { payload: JsonRecord; accountRef?: string; remembered?: boolean } | { result: ToolCallResult }
> => {
  const post = async (requestBody: JsonRecord) =>
    (await reqContext.client.post(path, { body: requestBody })) as JsonRecord;
  const refused = (error: unknown): { result: ToolCallResult } => {
    const failure = readApiFailure(error);
    if (!failure || !ACCOUNT_ACCESS_CODES.has(failure.code)) throw error;
    return { result: accountAccessErrorResult(failure, { lead, retryTool, remember: false }) };
  };
  try {
    return { payload: await post(body) };
  } catch (error) {
    const failure = readApiFailure(error);
    if (failure?.code !== 'ACCOUNT_CHOICE_REQUIRED' || body['account_ref']) return refused(error);
    const choice = await askForAccount(reqContext, { details: failure.details, purpose });
    if (!choice) return refused(error);
    if (choice.action !== 'accept')
      return { result: accountChoiceDeclinedResult(choice, failure.details, false) };
    // As a read Action does, "remember" saves the account once Access Control accepted it, even
    // when the provider then fails.
    const remember = async () => {
      if (!choice.remember) return false;
      const workspace = await sessionWorkspace(reqContext).catch(() => ({ id: undefined }));
      const app = readString(readRecord(failure.details)?.['app']);
      return workspace.id ? rememberAccount(reqContext, app, choice.ref, workspace.id) : false;
    };
    let payload: JsonRecord;
    try {
      payload = await post({ ...body, account_ref: choice.ref });
    } catch (retryError) {
      const retryFailure = readApiFailure(retryError);
      if (retryFailure && ACCOUNT_ACCESS_CODES.has(retryFailure.code)) return refused(retryError);
      await remember();
      throw retryError;
    }
    return { payload, accountRef: choice.ref, remembered: await remember() };
  }
};

const REQUEST_HINTS: Record<string, string> = {
  INTEGRATION_ACCOUNT_NOT_FOUND:
    "That account_ref is not one of this workspace's accounts. Use a ref exactly as a tool returned it (requestable); never invent one.",
  WORKSPACE_CONTEXT_MISMATCH:
    'The connection changed workspace. Check current_workspace, then ask again in the intended workspace.',
};

export const requestIntegrationAccessTool: McpTool = {
  metadata: {
    resource: 'integration_access',
    operation: 'write',
    tags: ['integration_access', 'read_actions'],
    httpMethod: 'post',
    httpPath: REQUESTS_PATH,
    operationId: 'create_my_integration_access_request_api_v2_me_integration_access_requests_post',
  },
  tool: {
    name: REQUEST_INTEGRATION_ACCESS_TOOL_NAME,
    title: "Ask an admin for one of the workspace's integration accounts",
    description:
      "Ask the workspace's admins to let the connected person use one of the workspace's integration accounts, such as the company HubSpot or Salesforce, that a tool listed as requestable or as needing an approver. Use it only when the person asks for access, with the reason they give in their own words; never on your own initiative and never with a reason you made up. Pass account_ref exactly as a tool returned it; never invent one. Free: it runs nothing and uses no Sanka Credits. The admins are told in Sanka and by e-mail; asking again while a request is pending returns that request. Tell the person it waits for an admin, and that their own login (Personal integrations) is the other way forward.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['account_ref', 'reason'],
      properties: {
        account_ref: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description:
            "The workspace account's ref, from a tool's requestable list or an account that needs an approver, such as channel:… .",
        },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          description: 'Why the person needs it, in their own words.',
        },
      },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        request_id: { type: 'string' },
        status: { type: 'string', description: 'pending until an admin decides.' },
        account_ref: { type: 'string' },
        message: { type: 'string' },
      },
    },
    securitySchemes: [{ type: 'oauth2' }],
    annotations: {
      title: "Ask an admin for one of the workspace's integration accounts",
      readOnlyHint: false,
      destructiveHint: false,
      // Asking again while one is pending returns the same request.
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  handler: async ({ reqContext, args }) => {
    const title = "Ask an admin for one of the workspace's integration accounts";
    const authError = requireAuthentication({ reqContext, toolTitle: title });
    if (authError) return authError;
    const ref = readString(args?.['account_ref']);
    const reason = readString(args?.['reason'])?.trim();
    if (!ref || !reason) {
      return asErrorResult(
        "`account_ref` and `reason` are required: the ref exactly as a tool listed it, and the person's own reason. Nothing was sent.",
      );
    }
    // The request notifies the admins of one workspace, so it names that workspace.
    const workspace = await sessionWorkspace(reqContext);
    if (!workspace.id) {
      return asErrorResult(
        'No Sanka workspace is selected for this connection. Nothing was sent. Pick one with list_workspaces and switch_workspace, then ask again.',
      );
    }
    try {
      const data: JsonRecord = envelopeData(
        await reqContext.client.post(REQUESTS_PATH, {
          body: { ref, reason, surface: 'mcp' },
          headers: { 'X-Sanka-MCP': 'true', 'X-Sanka-Expected-Workspace-ID': workspace.id },
          maxRetries: 0,
        }),
      );
      const requestID = readString(data['id']);
      const status = readString(data['status']) ?? 'pending';
      const message = `Asked the workspace's admins for access to ${ref} (request ${
        requestID ?? '?'
      }, ${status}). They are told in Sanka and by e-mail; the person is told in Sanka when an admin decides. Nothing ran and nothing was charged. Until then, the person can connect their own login under Personal integrations instead.`;
      return {
        content: [{ type: 'text', text: message }],
        structuredContent: { ok: true, request_id: requestID, status, account_ref: ref, message },
      };
    } catch (error) {
      const failure = readApiFailure(error);
      if (!failure || (failure.status !== undefined && failure.status >= 500)) throw error;
      const hint = REQUEST_HINTS[failure.code];
      const text = `Could not ask for access (${failure.code}): ${failure.message}${hint ? ` ${hint}` : ''}`;
      return {
        content: [{ type: 'text', text }],
        isError: true,
        structuredContent: {
          ok: false,
          status: 'error',
          status_code: failure.status,
          code: failure.code,
          message: failure.message,
          details: failure.details,
          retryable: false,
        },
      };
    }
  },
};
