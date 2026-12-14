import {
  addListMembersTool,
  buildProspectListTool,
  createNoteTool,
  createRecordListTool,
  LIST_MEMBERS_PER_CALL,
  listNotesTool,
  listRecordListsTool,
  NOTE_RECORDS_PER_CALL,
  removeListMembersTool,
} from '../../packages/mcp-server/src/record-list-tools';
import { crmAggregateRecordsTool } from '../../packages/mcp-server/src/crm-tools';
import { envelope, sendThroughSDK } from './crm/helpers';

const API = 'http://localhost:5000/api/v2';
const LIST = '539c8347-bcaa-4be4-aa68-d463a03880e7';
const ids = (count: number) => Array.from({ length: count }, (_, index) => `rec-${index}`);

describe('record list and note tools', () => {
  // The bug (rep request 2026-11-10): only company lists could be found, so a contact list id
  // was never known and the `lists` filter got a name instead.
  it('list_record_lists reads the lists of the object asked for, with their member counts', async () => {
    const { requests, result } = await sendThroughSDK({
      tool: listRecordListsTool,
      args: { object_type: 'contacts', mine: true, search: 'Own leads' },
      responses: [
        envelope({
          items: [
            {
              id: LIST,
              name: 'Own leads – Rep',
              object_type: 'contact',
              list_type: 'static',
              visibility: 'workspace',
              owner: { id: 7, name: 'Rep' },
              member_count: 301,
              permissions: { edit: true, edit_members: true, archive: true },
            },
          ],
          total: 1,
        }),
      ],
    });

    expect(requests.map((request) => request.url)).toEqual([
      `${API}/lists?object_type=contact&page=1&page_size=100&owner=me&q=Own%20leads`,
    ]);
    expect(result.structuredContent).toEqual({
      items: [
        {
          id: LIST,
          name: 'Own leads – Rep',
          object_type: 'contact',
          list_type: 'static',
          visibility: 'workspace',
          owner: 'Rep',
          member_count: 301,
          can_edit_members: true,
        },
      ],
      total: 1,
      page: 1,
      has_next: false,
    });
  });

  // The bug: an add or remove that goes to the wrong route, sends duplicates, or reports counts
  // the API did not return.
  it.each([
    [
      addListMembersTool,
      `${API}/lists/${LIST}/members`,
      { added: 33, already_members: 1, member_count: 301 },
    ],
    [removeListMembersTool, `${API}/lists/${LIST}/members/remove`, { removed: 34, member_count: 267 }],
  ])('%#: membership changes send the ids once, as a selection', async (tool, url, counts) => {
    const { requests, result } = await sendThroughSDK({
      tool,
      args: { list_id: LIST, record_ids: ['c-1', 'c-2', 'c-1'] },
      responses: [envelope({ list_id: LIST, not_found: 0, ...counts })],
    });

    expect(requests).toEqual([{ method: 'POST', url, body: { selection: { ids: ['c-1', 'c-2'] } } }]);
    expect(result.structuredContent).toMatchObject(counts);
  });

  // The guards: one call is one reviewable change, and a note is on at most the API's link limit.
  it.each([
    [addListMembersTool, { list_id: LIST, record_ids: ids(LIST_MEMBERS_PER_CALL + 1) }],
    [removeListMembersTool, { list_id: LIST, record_ids: ids(LIST_MEMBERS_PER_CALL + 1) }],
    [createNoteTool, { object_type: 'contact', record_ids: ids(NOTE_RECORDS_PER_CALL + 1), body: 'x' }],
  ])('%#: refuses an oversized call without sending anything', async (tool, args) => {
    const { requests, result } = await sendThroughSDK({ tool, args });

    expect(requests).toEqual([]);
    expect(result.isError).toBe(true);
  });

  // The bug: a note that lands on fewer records than asked, or as another activity type.
  it('create_note writes one note linked to every record', async () => {
    const { requests, result } = await sendThroughSDK({
      tool: createNoteTool,
      args: {
        object_type: 'contacts',
        record_id: 'c-1',
        record_ids: ['c-2'],
        title: 'Source',
        body: 'Found on x.com',
      },
      responses: [envelope({ id: 'n-1', activity_type: 'note', body: 'Found on x.com', links: [{}, {}] })],
    });

    expect(requests).toEqual([
      {
        method: 'POST',
        url: `${API}/activities`,
        body: {
          activity_type: 'note',
          title: 'Source',
          body: 'Found on x.com',
          links: [
            { object_type: 'contact', record_id: 'c-1' },
            { object_type: 'contact', record_id: 'c-2' },
          ],
        },
      },
    ]);
    expect(result.structuredContent).toMatchObject({ note: { id: 'n-1', linked_records: 2 } });
  });

  it('create_record_list posts a static company list with deduplicated initial ids', async () => {
    const { requests, result } = await sendThroughSDK({
      tool: createRecordListTool,
      args: {
        object_type: 'companies',
        name: 'Jin Yao Ong – Singapore – Direct Sales Prospects',
        record_ids: ['co-1', 'co-2', 'co-1'],
      },
      responses: [
        envelope({
          list: {
            id: LIST,
            name: 'Jin Yao Ong – Singapore – Direct Sales Prospects',
            object_type: 'company',
            list_type: 'static',
            visibility: 'workspace',
            owner: { id: 15, name: 'Jin Yao Ong' },
            member_count: 2,
            permissions: { edit: true, edit_members: true, archive: true },
          },
          membership: { list_id: LIST, added: 2, already_members: 0, not_found: 0, member_count: 2 },
        }),
      ],
    });

    expect(requests).toEqual([
      {
        method: 'POST',
        url: `${API}/lists`,
        body: {
          name: 'Jin Yao Ong – Singapore – Direct Sales Prospects',
          object_type: 'company',
          list_type: 'static',
          visibility: 'workspace',
          selection: { ids: ['co-1', 'co-2'] },
        },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      list: { id: LIST, member_count: 2 },
    });
  });

  it('build_prospect_list posts signal criteria and reports direct link, counts and shortfall', async () => {
    const { requests, result } = await sendThroughSDK({
      tool: buildProspectListTool,
      args: {
        list_name: 'Jin Yao Ong – Vietnam – Direct Sales Prospects',
        countries: ['VN'],
        signals: ['Hiring for sales or sales operations'],
        limit: 200,
      },
      responses: [
        envelope({
          list: {
            id: LIST,
            name: 'Jin Yao Ong – Vietnam – Direct Sales Prospects',
            object_type: 'company',
            list_type: 'static',
            visibility: 'workspace',
            owner: { id: 15, name: 'Jin Yao Ong' },
            member_count: 120,
            permissions: { edit: true, edit_members: true, archive: true },
          },
          list_url: `https://app.sanka.com/39467777/lists/${LIST}`,
          requested_limit: 200,
          found_count: 120,
          added_to_list: 120,
          already_on_list: 0,
          existing_crm_matched: 18,
          newly_created: 102,
          shortfall: 80,
          signal_db_count: 6,
          live_discovery_count: 114,
          companies: [
            {
              company_id: 'co-1',
              name: 'Base.vn',
              domain: 'base.vn',
              country: 'VN',
              buying_signal: 'Hiring B2B Account Executive',
              evidence_date: '2026-12-04',
              source_url: 'https://careers.base.vn/job/1',
              source: 'live_discovery',
              crm_status: 'created',
            },
          ],
          notes: [],
        }),
      ],
    });

    expect(requests).toEqual([
      {
        method: 'POST',
        url: `${API}/lists/prospect`,
        body: {
          list_name: 'Jin Yao Ong – Vietnam – Direct Sales Prospects',
          countries: ['VN'],
          query: '',
          signals: ['Hiring for sales or sales operations'],
          limit: 200,
          include_live_discovery: true,
          record_signal_notes: true,
          dry_run: false,
          visibility: 'workspace',
        },
      },
    ]);
    const first = result.content[0];
    const summaryText = first?.type === 'text' ? first.text : '';
    expect(summaryText).toContain(`https://app.sanka.com/39467777/lists/${LIST}`);
    expect(summaryText).toContain('Shortfall: 80');
    expect(result.structuredContent).toMatchObject({
      list_url: `https://app.sanka.com/39467777/lists/${LIST}`,
      found_count: 120,
      shortfall: 80,
    });
  });

  it('list_notes reads only the notes on the record', async () => {
    const { requests } = await sendThroughSDK({
      tool: listNotesTool,
      args: { object_type: 'company', record_id: 'co-1' },
    });

    expect(requests.map((request) => request.url)).toEqual([
      `${API}/activities?object_type=company&record_id=co-1&type=note&page=1&page_size=50`,
    ]);
  });
});

// The bug (rep request 2026-11-10): grouped counts reached only structuredContent, so a client
// that reads the tool's text saw one total and no groups.
it('aggregate_records sends group_by and lists the groups in its text', async () => {
  const { requests, result } = await sendThroughSDK({
    tool: crmAggregateRecordsTool,
    args: { object_type: 'contacts', group_by: ['lists'], limit: 2 },
    responses: [
      envelope({
        metrics: { count: 301 },
        group_by: 'lists',
        group_count: 3,
        groups: [
          { value: LIST, label: 'Own leads – Rep', count: 301 },
          { value: 'l-2', label: 'Reserve', count: 4 },
        ],
        object_type: 'contacts',
        scope: 'sanka',
      }),
    ],
  });

  expect(requests[0]).toMatchObject({
    method: 'POST',
    url: `${API}/records/aggregate`,
    body: { group_by: ['lists'], limit: 2, metrics: ['count'], object_type: 'contacts' },
  });
  expect(result.content[0]).toMatchObject({
    text: 'aggregate_records count for contacts: 301\nBy lists (3 groups, top 2 shown):\n- Own leads – Rep: 301\n- Reserve: 4',
  });
});
