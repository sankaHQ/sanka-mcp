# Sanka MCP Server Package

This package is the MCP application that powers the hosted Sanka endpoint.

It is maintained inside the standalone `sanka-mcp` repository:

- Repo: `https://github.com/sankaHQ/sanka-mcp`
- Hosted endpoint: `https://mcp.sanka.com/mcp`

## Building

```sh
git clone git@github.com:sankaHQ/sanka-mcp.git
cd sanka-mcp
./scripts/bootstrap
./scripts/build
```

## Running locally

```sh
export MCP_SERVER_AUTHORIZATION_SERVER_URL="http://app.localhost:8000"
export MCP_SERVER_INTERNAL_AUTHORIZATION_SERVER_URL="http://api.localhost:8000"
export MCP_SERVER_TOKEN_EXCHANGE_SHARED_SECRET="local-shared-secret"
export SANKA_BASE_URL="http://api.localhost:8000"
node ./packages/mcp-server/dist/index.js --transport=http --port=8080
```

The local web app must serve `/oauth/mcp/connect`; the local API must serve
`/oauth/internal/mcp-session-token` and use the same token-exchange secret.

HTTP request bodies must be uncompressed. Omit `Content-Encoding` or use
`identity`; compressed bodies receive HTTP 415 before authentication or decoding.

## MCP client examples

Remote MCP config using Connect Sanka:

```json
{
  "mcpServers": {
    "sanka": {
      "url": "https://mcp.sanka.com/mcp"
    }
  }
}
```

Do not configure static auth headers. The MCP server returns a signed Connect
Sanka URL from `connect_sanka` or protected tool results, then exchanges the
approved MCP session internally. Native MCP OAuth discovery and direct bearer
authentication are intentionally disabled.

Local stdio config with an already-issued Sanka token:

```json
{
  "mcpServers": {
    "sanka": {
      "command": "node",
      "args": ["/path/to/sanka-mcp/packages/mcp-server/dist/index.js"],
      "env": {
        "SANKA_API_KEY": "soat_your_sanka_oauth_access_token"
      }
    }
  }
}
```

`SANKA_API_KEY` is a local stdio process setting only. Hosted HTTP clients must
use Connect Sanka and cannot submit bearer or developer API tokens directly.

## Runtime model

The hosted endpoint on `/mcp` exposes the packaged AI-client tool surface:

- `auth_status`: read-only CRM auth readiness check
- Sandboxes — `list_sandboxes`, `get_sandbox_context`, `create_sandbox`, `sync_sandbox_data`, `get_sandbox_diff`, `refresh_sandbox`, `delete_sandbox`: manage a sandbox copy of the current workspace configuration; destructive refresh/delete require `confirm=true` after explicit user approval
- `invite_workspace_user`: invite one user after explicit approval with `confirm=true`; requires `expected_workspace_id` from a fresh `current_workspace` check and blocks if the write-time workspace differs
- `list_workspace_invitations`: list pending and historical invitations for the authenticated workspace
- `cancel_workspace_invitation`: cancel one pending invitation after explicit approval with `confirm=true`; requires the same write-time `expected_workspace_id` precondition
- `preview_workflow` / `start_workflow`: resolve the current MCP session workspace immediately before each request, pass it as a server-enforced precondition, and stop without previewing or writing if the request resolves to another workspace
- `list_workspace_messages`: read shared workspace/integration inbox threads from connected channels; prefer this for Sanka-connected Gmail, `/conversation`, Contact Conversation, shared inbox, group inbox, and workspace inbox
- `sync_workspace_messages`: pull latest shared workspace/integration inbox threads into Sanka; prefer this for connected Gmail integration inbox requests
- `update_workspace_message_draft`: replace the reviewed subject, body, To, CC, and BCC on one existing draft or scheduled workspace message; preserves the same thread, message id, channel, and attachments and never sends or creates a duplicate
- `get_workspace_message_thread`: load one shared workspace/integration inbox thread and its history/body; threads (here and in `list_workspace_messages`) carry `stage` (internal status) and `external_status` (what the customer is shown)
- `update_workspace_message_thread`: move a shared inbox thread to another stage, set its external status (`"stage"` follows the stage again) or reassign it, through `PATCH /api/v2/workspace/messages/inbox/items/message/{id}`; stage and external status are passed by name, internal value or id (names are looked up in the Messages inbox's stages and external statuses, the same ones inquiries use)
- `reply_workspace_message_thread`: send only after explicit user authorization with `confirm_send=true`; if multiple distinct personal/workspace sender addresses are connected, pass `expected_sender_email` only after the user confirms the resolved sender; returns the actual shared sender email
- `list_private_messages`: read-only private/personal account-level inbox review for the authenticated user only
- `sync_private_messages`: pull latest private/personal account-level inbox threads into Sanka only
- `get_private_message_thread`: load one private/personal account-level inbox thread and its history
- `reply_private_message_thread`: send only after explicit user authorization with `confirm_send=true`; if multiple distinct personal/workspace sender addresses are connected, pass `expected_sender_email` only after the user confirms the resolved sender; returns the actual personal sender email
- `archive_private_message_thread`: archive a private/personal account-level inbox thread
- `list_companies`: read-only company search
- `get_company`: load a single company
- `create_company`: create or upsert a company by external reference
- `update_company`: update a company
- `delete_company`: delete a company
- `list_contacts`: read-only contact search
- `get_contact`: load a single contact
- `create_contact`: create or upsert a contact by external reference
- `update_contact`: update a contact
- `delete_contact`: delete a contact
- `list_deals`: read-only deal search
- `get_deal`: load a single deal
- `list_deal_line_items`: list a deal's line items with their numeric ids and line-item property values
- `create_deal`: create or upsert a deal by external reference
- `update_deal`: update a deal
- `delete_deal`: delete a deal
- `list_deal_pipelines`: inspect deal pipelines and stages
- `create_deal_pipeline`: create a deal pipeline with ordered stages
- `update_deal_pipeline`: rename a deal pipeline or add, reorder, rename, hide or remove its stages, moving deals off removed stages
- `list_goals`: list active goals with this month's actual, target and pace
- `get_goal`: load a goal and its monthly targets for one fiscal year
- `get_goal_progress`: load a goal's target versus actual by month, period and person
- `list_goal_metrics`: list the goal templates and, per object, the measures, date fields and filters a goal can use
- `create_goal`: create a goal for the company, assigned people, or both
- `update_goal`: rename a goal or change its amount, custom definition or assigned people
- `set_goal_targets`: set or clear monthly targets for the company row and assigned people
- `delete_goal`: archive a goal
- Presentations — `get_presentation_catalog`, `list_presentations`, `create_presentation`, `get_presentation`, `update_presentation`, `preview_presentation`, `start_presentation_image_upload`, `append_presentation_image_upload_chunk`, `finish_presentation_image_upload`, `import_presentation_image`, `export_presentation`, `get_presentation_export`, `download_presentation_export`: build, preview, illustrate and edit Sanka Doc slide decks, in a migration program's Docs (`program_id`) or in Sanka Docs, and export them to PowerPoint or PDF; writes require `expected_workspace_id` and edits `expected_revision` (see `docs/presentation-tools.md`)
- `list_contract_templates`: review uploaded Contract templates
- `download_contract_template`: download a Contract template source file or signing PDF
- `upload_contract_template`: upload a PDF/DOC/DOCX Contract template
- `upload_contract_pdf`: create a Contract draft from uploaded PDF bytes
- `replace_contract_pdf`: replace the PDF of an existing draft Contract and reset document-derived signature fields
- `create_contract_from_template`: create a Contract draft from an uploaded template
- `get_contract_workflow_state`: load Contract signer/field/timeline readiness state
- `update_contract_metadata`: update Contract draft name or description
- `save_contract_signers`: save Contract signer rows
- `save_contract_recipients`: authoritatively replace draft signer and non-signing CC recipient lists
- `save_contract_place_fields`: save Contract signature field placements
- `send_contract_request`: send or resend a Contract signature request
- `schedule_contract_request`: schedule a Contract signature request
- `preview_buy_request`: preview a natural-language or structured product purchase request
- `create_buy_request`: create a draft Sanka Buy request
- `list_buy_requests`: list Sanka Buy requests
- `get_buy_request`: load one Sanka Buy request
- `update_buy_request`: update draft Sanka Buy fields
- `cancel_buy_request`: cancel a Sanka Buy request after explicit confirmation
- `source_buy_request`: start Shopify Global Catalog sourcing, link an existing procurement RFQ with `constraints.procurement_request_id`, or create a new RFQ for `constraints.vendor_company_ids`
- `sync_buy_rfq`: reconcile linked-RFQ vendor proposals into draft offer snapshots and read invitation state
- `list_buy_sourcing_runs`: list sourcing runs for a Buy request
- `get_buy_sourcing_run`: load one Buy sourcing run
- `select_buy_offer`: select one offer snapshot per Buy request line; pass
  `acknowledge_fee=true` only after the buyer explicitly accepts a quoted Cargo
  success fee
- `preview_buy_approval`: preview approval requirements for selected Buy offers
- `submit_buy_request`: submit selected Buy offers after explicit confirmation
- `create_buy_purchase_order`: create Company/Purchase Order handoff records after confirmation
- `get_buy_merchant_purchase`: inspect linked Company, Purchase Order, checkout, order, and Bill state
- `prepare_buy_checkout`: prepare a manual checkout URL after confirmation
- `confirm_buy_order`: record a user-confirmed external merchant order id
- `create_buy_bill`: create or reuse a Bill and optionally attach uploaded evidence file ids
- `preview_buy_accounting`: preview accounting export readiness without posting Journal entries
- `list_watchtower_findings`: list WatchTower waste findings with status/type filters
- `update_watchtower_finding`: confirm, dismiss, or reopen a WatchTower waste finding
- `create_buy_request_from_finding`: turn one WatchTower finding into a draft Sanka Buy request
- `get_watchtower_summary`: load the WatchTower spend summary with category and top-vendor breakdowns
- `list_orders`: read-only order search
- `get_order`: load a single order
- `create_order`: create an order
- `update_order`: update an order
- `delete_order`: delete an order
- `list_estimates`: read-only estimate review
- `get_estimate`: load a single estimate
- `create_estimate`: create an estimate
- `update_estimate`: update an estimate
- `delete_estimate`: delete an estimate
- `list_invoices`: read-only invoice review
- `get_invoice`: load a single invoice
- `list_invoice_line_items`: list invoice line items, including custom property values
- `download_invoice_pdf`: download an invoice PDF
- `send_invoice_email`: create, send, or schedule an invoice PDF email, or replace generated PDFs on an existing draft without sending
- `create_invoice`: create an invoice
- `update_invoice`: update an invoice
- `delete_invoice`: delete an invoice
- `list_tickets`: read-only ticket search
- `get_ticket`: load a single ticket
- `create_ticket`: create a ticket
- `update_ticket`: update a ticket
- `delete_ticket`: delete a ticket
- `list_ticket_pipelines`: inspect ticket pipelines and stages
- `update_ticket_status`: update only a ticket stage or status
- Sanka Bot (formerly Sanka Desk; the tools, scopes and error codes keep `desk`; workspaces without it answer `DESK_NOT_ENABLED`) — `desk_create_ticket`, `desk_get_ticket_status`, `desk_list_my_tickets`: the connected user files an IT request (access, accounts, login, joiners and leavers, app settings) and follows their own requests by UUID or `#123`. The create sends the session's workspace as `X-Sanka-Expected-Workspace-ID` and an idempotency `client_key` (derived from the text within the hour when omitted). There is no approve tool; replies, confirmations and approvals happen on the Sanka Bot page or where the request came from. These are not the Flow ticket tools above.
- Sanka Bot Actions (the changes Sanka Bot makes in chat or in a Sanka Bot Workflow, such as `hubspot_account_setup`; scopes `desk_actions:read` / `desk_actions:write`) — `desk_list_actions`, `desk_preview_action`, `desk_run_action`, `desk_list_my_approvals`: list the Actions the connected person may ask for with each integration's rule for them, preview one with nothing filed (decision, plan, risk, approvers, Sanka Credits, `plan_hash`), then file it only after the person said yes to "Create this ticket?" (`plan_hash` and `confirmed: true`, no client retry, `X-Sanka-Expected-Workspace-ID`). Runs are billed in Sanka Credits like every Sanka Bot action; `credits_short` or a later `DESK_CREDITS_REQUIRED` means an admin must add Sanka Credits (`credits_url`). Follow a run with `desk_get_ticket_status`, which gives the approval page (`approval_url`) while it waits. `desk_list_my_approvals` lists approvals waiting for the person with their approval pages; no tool decides an approval.
- Read Actions (searches and totals in the connected person's own HubSpot or Salesforce; scopes `read_actions:read` / `read_actions:write`) — `list_read_actions`, `run_read_action`, `get_read_action_run`: list the Actions with their Sanka Credit price, input JSON Schema and whether the person's own CRM login is connected (with `connect_url`), run one with `action_key` and `inputs`, and read a run again later. Runs read as the person's own login from Personal integrations, so the CRM's permissions decide the rows; each completed run is charged, refusals and failures are not. The run sends `X-Sanka-Expected-Workspace-ID`, never retries, and sends a `client_key` derived from the action key and inputs when none is given, so a repeated identical call returns the first run without a second charge. Results carry `method` (filters, query sent, records scanned, `complete`, `as_of`).
- Sanka Bot sales call drafts (`desk_actions:read` and `desk_actions:write`) — `desk_get_call_draft_setup` returns the signed-in member's workspace and personal goal setting. On explicit request, use its `workspace_id` with `desk_set_call_draft_setup`, `confirmed: true`, `enabled: true` and a `goal_name` to create or reuse a private operational goal. An editable locked Sanka goal can also be selected by `goal_id`. To pause, pass its exact ID and `enabled: false`. Re-read the setting to verify it. The tools never fetch transcripts, return draft text or send email.
- Sanka Bot Workflows (scopes `desk_actions:read` / `desk_actions:write`) — `desk_list_workflows`, `desk_preview_workflow`, `desk_run_workflow`: a workspace admin starts a published Sanka Bot Workflow that runs a Sanka Bot Action on a schedule (run only; building and editing stay on the Sanka Bot console). The preview says whether a run would open its Action ticket and gives that ticket's plan with the person as requester and a `plan_hash`; the run needs the hash and `confirmed: true` after the person said yes to "Run this workflow?", pins the workspace, never retries and takes a `client_key`. The person is the Action ticket's requester, so each integration's rule judges them as an AI client; follow the ticket with `desk_list_my_tickets` and `desk_get_ticket_status`.
- Inquiries (scopes `inquiries:read` / `inquiries:write`; workspaces without it answer `INQUIRIES_NOT_ENABLED`) — `list_inquiries`, `get_inquiry`, `read_inquiry_attachment`, `list_inquiry_agents`, `reply_inquiry`, `update_inquiry`, `list_inquiry_pipelines`, `create_ticket_from_inquiry`, `link_inquiry_feature_request`, `list_feature_requests`, `update_feature_request`, `list_inquiry_knowledge`, `add_inquiry_knowledge`: the conversations a workspace's own customers start through Sanka's channels (chat widget, hosted link, e-mail, API or in-app), shown in Messages next to the provider threads, one tool per `/api/v2/inquiries` route. `update_inquiry` also sets `external_status_id` (`"stage"` follows the stage again). Inquiries take a UUID or a display id (`INQ-42`, looked up through the list route with an exact `standard:formatted_inquiry_id` filter). `list_inquiries` with a `query` that is a UUID or `INQ-42` returns that inquiry alone. `get_inquiry` marks internal notes `internal: true` and lists files under `attachment_files`; `read_inquiry_attachment` returns an image or one rendered PDF page from `GET /api/v2/inquiries/{id}/attachments/{attachment_id}`. `list_inquiry_agents` reads the Inquiries agents (`/api/v2/inquiries/settings/agents`, Inquiries settings permission) and otherwise falls back to the active workspace users; `update_inquiry`, `list_inquiries` and `update_workspace_message_thread` also take an assignee e-mail. `reply_inquiry` with `visibility: public` first returns a preview and a `confirmation_token` bound to that inquiry and text, carrying a fresh `client_message_id`; it sends only with `confirm: true` and that token, so a retry with the same token is the same message (`duplicate: true`) and the same text later needs a new preview. `reply_inquiry.attachments` takes up to five PDFs or images as base64 (8 MiB total), sent as multipart and bound into the confirmation token. Internal notes need no preview and get a new `client_message_id` per call unless one is passed. `create_ticket_from_inquiry` is not idempotent. `add_inquiry_knowledge` takes a `url`, a `site_url` (with `path_prefix`) or a base64 `file` (8 MiB). Records link to tickets and other objects through `create_association` / `list_associations` with object `inquiries`. Model keys are never exposed. Sanka Support runs on Inquiries: Sanka staff work customers' Sanka Support tickets as inquiries of Sanka's own workspace with these tools, under that workspace's Inquiries permissions (the `support_admin_*` tools were removed). These are not the Flow ticket or Sanka Bot tools.
- Sanka Support tickets — `support_list_my_tickets`, `support_get_my_ticket`: any connected user reads the tickets they opened, or that a teammate shared, in the connected workspace: open or closed, whether Sanka AI or Sanka Support replied, and the conversation. They never see the internal status, the assignee or a staff member's name, and cannot reply. Sanka staff answer these tickets with the Inquiries tools in Sanka's own workspace.
  - Ticket messages list attachment IDs under `attachment_files`. Pass one to `support_read_my_attachment`. The tool returns PNG, JPEG, GIF and WebP images up to 4 MiB, or a selected page of a PDF up to 25 MiB as an image. PDF previews use Poppler's `pdftocairo`, included in the hosted container. Install Poppler when running the server locally if you need PDF previews.
- `list_expenses`: read-only expense review
- `get_expense`: load a single expense and its attached files
- `upload_expense_attachment`: upload a receipt image (PNG, JPEG, WebP, HEIC, GIF) or PDF (from `receipt_file` on hosts that support `openai/fileParams`, or `filename` + `content_base64`) and return a `file_id`
- `start_expense_attachment_upload`, `append_expense_attachment_upload_chunk`, `finish_expense_attachment_upload`: chunked base64 upload for large client-local receipt PDFs or images
- `create_expense`: create an expense (status defaults to `submitted`; pass receipt payment date in `due_date` or `payment_date` and uploaded receipts in `attachment_file_ids`)
- `update_expense`: update an expense
- `delete_expense`: delete an expense
- ChatGPT Flow expense tools (when `SANKA_MCP_FLOW_APP_ENABLED=1`, exposed on `/chatgpt` with workspace pinning and SHA-256 `review_token` confirmation): `upload_flow_expense_receipt`, `preview_flow_expense`, `submit_flow_expense`, `get_flow_expense`, `list_flow_expenses`
- `list_properties`: inspect object property definitions
- `get_property`: load a single property definition
- `create_property`: create a custom property
- `update_property`: update a custom property
- `delete_property`: delete a custom property
- Pass `line_item: true` to the five property tools for line-item properties, the custom columns on the line items of deals, orders, estimates, invoices, purchase orders, subscriptions and disbursements
- `get_calendar_bootstrap`: load calendar booking context
- `check_calendar_availability`: inspect available booking slots
- `create_calendar_attendance`: book a calendar attendance
- `cancel_calendar_attendance`: cancel a calendar attendance
- `reschedule_calendar_attendance`: reschedule a calendar attendance
- `list_signal_bookings`: Sanka Admins only, read-only list of meetings booked from Sanka Signal outreach links
- `get_signal_booking`: Sanka Admins only, read one Signal booking with its routing, assignment trace and timeline
- `browser_use`: run a governed, allowlisted browser workflow through a configured worker

Local stdio development keeps the broader `full` profile available, including:

- `search_docs`: local in-memory search over `src/generated/sdk-method-docs.ts`, which `pnpm generate:sdk-method-docs` builds from the TypeScript client
- `execute`: local code execution against the internal Sanka TypeScript client

## Browser worker

`browser_use` does not run browser automation inside the MCP request process. Configure a separate worker and point the MCP server to it:

```sh
export SANKA_BROWSER_USE_WORKER_TOKEN="shared-secret"
pnpm --dir packages/mcp-server browser-use-worker
```

In the MCP server process:

```sh
export SANKA_BROWSER_USE_WORKER_URL="http://127.0.0.1:8787/run"
export SANKA_BROWSER_USE_WORKER_TOKEN="shared-secret"
```

Worker-side settings:

- `SANKA_BROWSER_USE_WORKER_TOKEN`: optional bearer token for `/run`
- `SANKA_BROWSER_USE_PROFILE_ROOT`: persistent browser profile directory
- `SANKA_BROWSER_USE_ARTIFACT_DIR`: screenshots and downloaded/uploaded files
- `SANKA_BROWSER_USE_HEADED`: set to `true` for local login recovery
- `AGENT_BROWSER_BIN`: path to the `agent-browser` executable

The worker currently implements `demo.hubspot.company_avatar` with the `agent_browser` driver.

No Stainless-hosted runtime services are required.
