import { defineDeskTool, deskResult, envelopeData } from './desk-tools';
import { readString } from './tool-factories';
import { asErrorResult } from './types';

const NULLABLE_STRING = { type: ['string', 'null'] };
const CALL_SETUP_PATH = '/api/v2/desk/my/call-draft-setup';
const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const uuid = new RegExp(UUID_PATTERN);
const CALL_SETUP_OUTPUT = {
  type: 'object' as const,
  required: [
    'workspace_id',
    'workspace_code',
    'workspace_name',
    'enabled',
    'goal_id',
    'goal_name',
    'sends_email',
    'message',
  ],
  properties: {
    workspace_id: { type: 'string' },
    workspace_code: { type: 'string' },
    workspace_name: { type: 'string' },
    enabled: { type: 'boolean' },
    goal_id: NULLABLE_STRING,
    goal_name: NULLABLE_STRING,
    sends_email: { type: 'boolean', const: false },
    message: { type: 'string' },
  },
};

// Return just the setting, never a draft inbox or a transcript.
const callSetupResult = (
  response: unknown,
  expected?: {
    workspaceId: string;
    enabled: boolean;
    goalId: string | undefined;
    goalName: string | undefined;
  },
) => {
  const { workspace_id, workspace_code, workspace_name, enabled, goal_name, goal_id, sends_email } =
    envelopeData(response);
  const wrongDestination =
    enabled &&
    ((expected?.goalId !== undefined && expected.goalId !== goal_id) ||
      (expected?.goalName !== undefined && expected.goalName !== goal_name));
  if (
    typeof workspace_id !== 'string' ||
    !uuid.test(workspace_id) ||
    !readString(workspace_code) ||
    typeof workspace_name !== 'string' ||
    typeof enabled !== 'boolean' ||
    sends_email !== false ||
    (enabled ?
      typeof goal_id !== 'string' || !uuid.test(goal_id) || !readString(goal_name)
    : goal_id !== null || goal_name !== null) ||
    wrongDestination ||
    (expected && (expected.workspaceId !== workspace_id || expected.enabled !== enabled))
  ) {
    return asErrorResult(
      'Could not verify the personal setting. Read desk_get_call_draft_setup before any further change.',
    );
  }
  return deskResult(
    { workspace_id, workspace_code, workspace_name, enabled, goal_name, goal_id, sends_email },
    [
      `Workspace ${workspace_name} (${workspace_code}, workspace_id ${workspace_id}).`,
      enabled ?
        `Future eligible Sanka Recorder transcripts produce private follow-up drafts for review in Sanka Bot goal "${goal_name}" (${goal_id}).`
      : 'Personal call drafts are off.',
      'No email is sent. Record with consent and confirm one customer and one deal when saving.',
    ],
  );
};

export const deskGetCallDraftSetupTool = defineDeskTool({
  name: 'desk_get_call_draft_setup',
  title: 'Check personal sales call drafts',
  description:
    'Check my Sanka Bot goal for automatically drafting sales follow-up emails after transcription. Returns my workspace and current destination only. No recordings or draft text.',
  operation: 'read',
  resource: 'desk_actions',
  tags: ['desk', 'goals', 'call_drafts'],
  httpMethod: 'get',
  httpPath: CALL_SETUP_PATH,
  failureLead: 'Could not read personal call draft settings',
  operationId: 'get_call_draft_setup_api_v2_desk_my_call_draft_setup_get',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  outputSchema: CALL_SETUP_OUTPUT,
  run: async (ctx) => callSetupResult(await ctx.client.get(CALL_SETUP_PATH)),
});

export const deskSetCallDraftSetupTool = defineDeskTool({
  name: 'desk_set_call_draft_setup',
  title: 'Set up a personal Sanka Bot goal for sales call drafts',
  description:
    'Enable or pause private follow-up email drafts after future eligible Sanka Recorder transcriptions. Read desk_get_call_draft_setup first. Only on explicit user request for that workspace and goal. To enable, supply exactly one of goal_name (create and lock a private operational goal or reuse your matching locked one) or goal_id (existing editable locked Sanka goal). To pause, supply the active goal_id. Never replace another goal automatically. No recording, backfill or email delivery.',
  operation: 'write',
  resource: 'desk_actions',
  tags: ['desk', 'goals', 'call_drafts'],
  httpMethod: 'post',
  httpPath: CALL_SETUP_PATH,
  failureLead: 'Call draft settings were not changed',
  errorHints: {
    DESK_SETTINGS_CONFLICT:
      'Read desk_get_call_draft_setup again. Ask the person before pausing or changing another destination.',
  },
  operationId: 'set_call_draft_setup_api_v2_desk_my_call_draft_setup_post',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['workspace_id', 'enabled', 'confirmed'],
    properties: {
      workspace_id: {
        type: 'string',
        pattern: UUID_PATTERN,
        description: 'Use the workspace_id returned by desk_get_call_draft_setup.',
      },
      goal_name: { type: 'string', minLength: 1, maxLength: 200 },
      goal_id: { type: 'string', pattern: UUID_PATTERN },
      enabled: { type: 'boolean' },
      confirmed: {
        type: 'boolean',
        const: true,
        description: 'True only for a change the user explicitly requested.',
      },
    },
  },
  outputSchema: CALL_SETUP_OUTPUT,
  run: async (ctx, args) => {
    const workspaceId = readString(args?.['workspace_id']);
    const enabled = args?.['enabled'];
    const goalId = readString(args?.['goal_id'])?.toLowerCase();
    const goalName = readString(args?.['goal_name']);
    if (
      args?.['confirmed'] !== true ||
      !workspaceId ||
      !uuid.test(workspaceId) ||
      typeof enabled !== 'boolean' ||
      !!goalId === !!goalName ||
      (goalId && !uuid.test(goalId)) ||
      (!enabled && !goalId)
    ) {
      return asErrorResult(
        'Confirm the workspace and change. Supply one goal_id or, only to enable, one goal_name.',
      );
    }
    const response = await ctx.client.post(CALL_SETUP_PATH, {
      body: { enabled, confirmed: true, ...(goalId ? { goal_id: goalId } : { goal_name: goalName }) },
      headers: { 'X-Sanka-MCP': 'true', 'X-Sanka-Expected-Workspace-ID': workspaceId },
      maxRetries: 0,
    });
    return callSetupResult(response, { workspaceId, enabled, goalId, goalName });
  },
});
