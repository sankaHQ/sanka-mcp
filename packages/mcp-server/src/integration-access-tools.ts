// Access Control for the workspace's integration accounts (sanka-api
// docs/specs/integration-access/README.md; contract: umbrella plan/access-control/contract.md).
// Read Actions, live integration records and integration writes name the account they use
// (`account_ref`). When the person can use several and named none, the API answers 409
// ACCOUNT_CHOICE_REQUIRED and nothing runs or is charged. A client that declared form elicitation on
// a connection that keeps it (stdio, or any transport where one server instance serves the whole
// session) is asked here and the call is sent again with the answer. The hosted HTTP server keeps no
// MCP session: every POST gets a new server that never saw the client's initialize, and an
// elicitation answer would arrive in another POST that no waiting call could receive. So hosted
// clients always get the options back, to ask the person in the conversation.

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
};

const optionList = (value: unknown): AccountOption[] =>
  (Array.isArray(value) ? value : []).flatMap((item) => {
    const option = readRecord(item);
    const ref = readString(option?.['ref']);
    if (!option || !ref) return [];
    return [
      { ref, label: readString(option['label']) ?? ref, kind: readString(option['kind']) ?? 'workspace' },
    ];
  });

/** The channel id of a workspace account ref (`channel:<id>`), sent as `channel_id` as well. */
export const channelIdOfRef = (ref: string | undefined): string | undefined =>
  ref ? /^channel:(.+)$/i.exec(ref.trim())?.[1] : undefined;

const kindLabel = (kind: string): string =>
  kind === 'personal' ? "the person's own login" : "the workspace's account";

const optionLine = (option: AccountOption): string =>
  `- "${option.label}" (${kindLabel(option.kind)}): account_ref "${option.ref}"`;

/**
 * The workspace accounts the person could ask an admin for: `requestable`, and the accounts held
 * back because they need an approver (`not_usable`), which a live call cannot wait for.
 */
export const requestableOf = (detailsValue: unknown): { ref: string; label: string }[] => {
  const details = readRecord(detailsValue) ?? {};
  const seen = new Set<string>();
  return [...optionList(details['requestable']), ...optionList(details['not_usable'])].flatMap((item) => {
    if (seen.has(item.ref)) return [];
    seen.add(item.ref);
    return [{ ref: item.ref, label: item.label }];
  });
};

export const requestableLines = (details: JsonRecord): string[] =>
  requestableOf(details).map((item) => `- "${item.label}": account_ref "${item.ref}"`);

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
  // Accounts that need an approver are never options: the person can ask an admin for them.
  const held =
    requestable.length > 0 ?
      [
        `These accounts need an approver, so they cannot be used here; if the person wants one of them, ${ASK_ADMIN}:`,
        ...requestable,
      ]
    : [];
  const reason = readString(details['reason']);
  switch (code) {
    case 'ACCOUNT_CHOICE_REQUIRED':
      return [
        `The person can use more than one ${app} account. Ask them which one, naming the accounts by their labels below; never pick one for them ("my own" means their own login). Then call ${retryTool} again with account_ref set to the chosen account's ref${
          remember ? ', and remember: true if they want it used next time' : ''
        }. Never invent a ref.`,
        ...options.map(optionLine),
        ...held,
      ].join('\n');
    case 'ACCOUNT_NOT_ALLOWED':
      return [
        `That account_ref is not one this person can use for ${app}. Never invent or guess a ref: use one listed here, or ask the person which account they mean.`,
        ...options.map(optionLine),
        ...held,
      ].join('\n');
    case 'ACCESS_REQUIRED':
      if (reason === 'needs_approval') {
        return [
          `This ${app} account needs an approver before it can be used, and a live read cannot wait for one: an approver must allow this person to use it. If the person wants that, they can ask a workspace admin with request_integration_access and the reason they give. Or they can connect their own ${app} login (Connect link).`,
          ...requestable,
        ].join('\n');
      }
      if (reason === 'token_not_allowed') {
        return `This credential may not use the workspace's ${app} accounts: only Sanka's own OAuth sign-in from an AI client, or a workspace admin's token, can. Tell the person so; a workspace admin can do this for them.`;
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
                })`,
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
  const requestable = requestableOf(failure.details);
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
      ...(requestable.length > 0 ? { requestable } : undefined),
      ...(url ? { connect_url: url } : undefined),
      ctx_id: failure.ctxID,
      retryable: false,
    },
  };
};

/**
 * Runs a live read or write that names its account. When the person can use several and named
 * none, asks them where the client can be asked (see the top of this file) and runs it again with
 * their choice; otherwise an Access Control refusal comes back as `result`, with nothing run. Any
 * other failure is thrown as before. `attempt(ref)` runs the call, with `ref` once one was chosen.
 * Where the client can be asked, the workspace is read once, before the first attempt, and reused
 * to save a remembered choice in the workspace the call ran in.
 */
export const runWithAccountChoice = async <T>(
  reqContext: McpRequestContext,
  {
    attempt,
    named,
    purpose,
    lead,
    retryTool,
  }: {
    attempt: (ref: string | undefined) => Promise<T>;
    named: boolean;
    purpose: string;
    lead: string;
    retryTool: string;
  },
): Promise<{ value: T; accountRef?: string; remembered?: boolean } | { result: ToolCallResult }> => {
  // Only a client that can be asked can remember a choice: read its workspace before the first
  // call, so the choice is saved in the workspace the call ran in.
  const workspace =
    reqContext.elicit ? await sessionWorkspace(reqContext).catch((): { id?: string } => ({})) : {};
  const refused = (error: unknown): { result: ToolCallResult } => {
    const failure = readApiFailure(error);
    if (!failure || !ACCOUNT_ACCESS_CODES.has(failure.code)) throw error;
    return { result: accountAccessErrorResult(failure, { lead, retryTool, remember: false }) };
  };
  try {
    return { value: await attempt(undefined) };
  } catch (error) {
    const failure = readApiFailure(error);
    if (failure?.code !== 'ACCOUNT_CHOICE_REQUIRED' || named) return refused(error);
    const choice = await askForAccount(reqContext, { details: failure.details, purpose });
    if (!choice) return refused(error);
    if (choice.action !== 'accept') {
      return { result: accountChoiceDeclinedResult(choice, failure.details, false) };
    }
    // As a read Action does, "remember" saves the account once Access Control accepted it, even
    // when the provider then fails.
    const remember = async () =>
      choice.remember && workspace.id ?
        rememberAccount(
          reqContext,
          readString(readRecord(failure.details)?.['app']),
          choice.ref,
          workspace.id,
        )
      : false;
    let value: T;
    try {
      value = await attempt(choice.ref);
    } catch (retryError) {
      const retryFailure = readApiFailure(retryError);
      if (retryFailure && ACCOUNT_ACCESS_CODES.has(retryFailure.code)) return refused(retryError);
      await remember();
      throw retryError;
    }
    return { value, accountRef: choice.ref, remembered: await remember() };
  }
};

/**
 * Names the workspace account a live call used, from the channel the API reports in its answer
 * (`channel_id`, `channel_name`); only when the answer names none, from the ref that was sent.
 */
export const withAccountLine = (
  result: ToolCallResult,
  reported: JsonRecord,
  { sentRef, remembered }: { sentRef?: string | undefined; remembered?: boolean | undefined },
): ToolCallResult => {
  if (result.isError) return result;
  const channelID = readString(reported['channel_id']);
  const ref = channelID ? `channel:${channelID}` : sentRef;
  const name = readString(reported['channel_name']);
  if (!ref && !name) return result;
  const line = `Used the workspace's account ${[name, ref ? `(${ref})` : undefined]
    .filter(Boolean)
    .join(' ')}: name it in the answer.${remembered ? ' Saved as the account to use next time.' : ''}`;
  const [first, ...rest] = result.content;
  return {
    ...result,
    content:
      first?.type === 'text' ? [{ ...first, text: `${first.text}\n${line}` }, ...rest] : result.content,
    structuredContent: { ...result.structuredContent, ...(ref ? { account_ref: ref } : undefined) },
  };
};

/**
 * Wraps a tool whose call can use a workspace account (an integration list or write): when
 * `applies(args)`, `account_ref` `channel:<id>` is sent as `channel_id` too (the API takes either;
 * production before Access Control reads only `channel_id`, and deletes take only `channel_id`),
 * ACCOUNT_CHOICE_REQUIRED asks the person or returns the options, and the answer names the account
 * the API reports it used. Nothing runs on a refusal, so running it again after a choice is safe.
 * These calls use only the workspace's accounts, never a personal login.
 */
export const withAccountChoice = (
  mcpTool: McpTool,
  { applies, lead }: { applies: (args: JsonRecord) => boolean; lead: string },
): McpTool => ({
  ...mcpTool,
  handler: async ({ reqContext, args }) => {
    if (!args || !applies(args)) return mcpTool.handler({ reqContext, args });
    const accountRef = readString(args['account_ref']);
    const channelID = readString(args['channel_id']);
    if (accountRef && !channelIdOfRef(accountRef)) {
      return asErrorResult(
        `account_ref "${accountRef}" is not a workspace account: this uses the workspace's accounts (channel:<id>), never a personal login. ${lead}.`,
      );
    }
    const argsFor = (ref: string | undefined): JsonRecord => {
      const chosen = ref ?? accountRef;
      const channel = ref ? channelIdOfRef(ref) : channelID ?? channelIdOfRef(chosen);
      return {
        ...args,
        ...(chosen ? { account_ref: chosen } : {}),
        ...(channel ? { channel_id: channel } : {}),
      };
    };
    const run = await runWithAccountChoice(reqContext, {
      attempt: (ref) => mcpTool.handler({ reqContext, args: argsFor(ref) }),
      named: Boolean(accountRef || channelID),
      purpose: `for ${mcpTool.tool.name}`,
      lead,
      retryTool: mcpTool.tool.name,
    });
    if ('result' in run) return run.result;
    return withAccountLine(run.value, readRecord(run.value.structuredContent) ?? {}, {
      sentRef: run.accountRef ?? accountRef,
      remembered: run.remembered,
    });
  },
});

const WRITE_TARGETS = new Set(['integration', 'both']);

/** An integration write (target integration or both on companies, contacts and deals). */
export const withIntegrationWriteAccountChoice = (mcpTool: McpTool): McpTool =>
  withAccountChoice(mcpTool, {
    applies: (args) => WRITE_TARGETS.has(readString(args['target'])?.toLowerCase() ?? ''),
    lead: 'Nothing was written',
  });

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
