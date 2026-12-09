import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  BrowserDriverClient,
  BrowserUseWorkerConfig,
  BrowserUseWorkerPayload,
  BrowserUseWorkerResponse,
} from './types';

/**
 * `public.read_page`: Sanka Bot's read-only look at one public web page
 * (sanka-api `app/service/desk/agent/reach/browser.py`, plan/sanka-bot/agentic 004).
 *
 * One https:// page in a fresh browser profile that is deleted afterwards: no stored login, no
 * cookies kept, no click, no typing, no form sent. The address and the page the browser ends on
 * must be public (no private, loopback, link-local or metadata address). It returns the page's
 * visible text cut into pages (`input.page` picks one) and a reference to one screenshot.
 */

export type PublicReadPageResult = {
  url: string;
  title: string;
  text: string;
  page: number;
  pages: number;
  screenshot: { ref: string } | null;
};

export type AddressLookup = (hostname: string) => Promise<string[]>;

export const PAGE_CHARS = 6000;
const MAX_PAGES = 20;
const OPEN_TIMEOUT_MS = 25000;
const STEP_TIMEOUT_MS = 8000;

const defaultLookup: AddressLookup = async (hostname) =>
  (await dns.lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

const ipv4Private = (address: string): boolean => {
  const [a = 0, b = 0, c = 0] = address.split('.').map((part) => Number.parseInt(part, 10));
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
};

/** Whether an address is anything but a public unicast one. */
export const isPrivateAddress = (address: string): boolean => {
  const kind = net.isIP(address);
  if (kind === 4) {
    return ipv4Private(address);
  }
  if (kind !== 6) {
    return true;
  }
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped?.[1]) {
    return ipv4Private(mapped[1]);
  }
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    /^fe[89ab]/.test(lower) ||
    lower.startsWith('ff') ||
    lower.startsWith('64:ff9b:') ||
    lower.startsWith('2001:db8:')
  );
};

/** A public https:// address, or why it is refused. */
export const checkPublicUrl = async (
  value: string,
  lookup: AddressLookup = defaultLookup,
): Promise<{ ok: true; url: string } | { ok: false; reason: string }> => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'not_a_url' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'not_https' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials_in_url' };
  }
  if (url.port && url.port !== '443') {
    return { ok: false, reason: 'non_standard_port' };
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    !(net.isIP(hostname) || hostname.includes('.'))
  ) {
    return { ok: false, reason: 'private_address' };
  }
  let addresses: string[];
  try {
    addresses = net.isIP(hostname) ? [hostname] : await lookup(hostname);
  } catch {
    return { ok: false, reason: 'not_resolved' };
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    return { ok: false, reason: 'private_address' };
  }
  return { ok: true, url: url.toString() };
};

const TEXT_SCRIPT = "JSON.stringify({text: document.body ? document.body.innerText : ''})";

const parseText = (stdout: string): string => {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return '';
  }
  try {
    let parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'string') {
      parsed = JSON.parse(parsed);
    }
    const text = (parsed as { text?: unknown } | null)?.text;
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
};

const tidy = (text: string): string =>
  text
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line, index, lines) => line.length > 0 || (index > 0 && lines[index - 1] !== ''))
    .join('\n')
    .trim();

/** One page of the text: `page` 1 first, clamped to the pages there are. */
export const pageOf = (text: string, page: number): { text: string; page: number; pages: number } => {
  const kept = text.slice(0, PAGE_CHARS * MAX_PAGES);
  const pages = Math.max(1, Math.ceil(kept.length / PAGE_CHARS));
  const chosen = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  return { text: kept.slice((chosen - 1) * PAGE_CHARS, chosen * PAGE_CHARS), page: chosen, pages };
};

const respond = (
  payload: BrowserUseWorkerPayload,
  runId: string,
  status: 'succeeded' | 'refused' | 'timeout' | 'failed',
  message: string,
  result?: PublicReadPageResult | Record<string, unknown>,
): BrowserUseWorkerResponse => ({
  status,
  worker_run_id: runId,
  workflow: payload.workflow,
  driver: payload.driver ?? 'agent_browser',
  dry_run: false,
  confirm: false,
  result: (result ?? {}) as Record<string, unknown>,
  warnings: [],
  message,
});

export const runPublicReadPageWorkflow = async ({
  config,
  driver,
  payload,
  runId,
}: {
  config: BrowserUseWorkerConfig;
  driver: BrowserDriverClient;
  payload: BrowserUseWorkerPayload;
  runId: string;
}): Promise<BrowserUseWorkerResponse> => {
  const lookup = defaultLookup;
  const input = payload.input ?? {};
  const requested = typeof input['url'] === 'string' ? input['url'].trim() : '';
  const page = typeof input['page'] === 'number' ? input['page'] : 1;
  const checked = await checkPublicUrl(requested, lookup);
  if (!checked.ok) {
    return respond(payload, runId, 'refused', 'This address cannot be opened: only public https:// pages.', {
      reason: checked.reason,
    });
  }

  const session = `public_read_${crypto.randomUUID()}`;
  const profilePath = path.join(config.profileRoot, 'public-read', runId);
  await fs.mkdir(profilePath, { recursive: true });
  const step = { session, profilePath, timeoutMs: STEP_TIMEOUT_MS };
  try {
    const opened = await driver.open({
      session,
      profilePath,
      url: checked.url,
      headed: false,
      timeoutMs: OPEN_TIMEOUT_MS,
    });
    if (opened.exitCode !== 0) {
      const timedOut = /time(d)?\s?out/i.test(opened.stderr) || opened.durationMs >= OPEN_TIMEOUT_MS;
      return respond(
        payload,
        runId,
        timedOut ? 'timeout' : 'failed',
        timedOut ? 'The page did not finish loading in time.' : 'The page could not be opened.',
      );
    }
    // A redirect may land anywhere: the page read must be public too.
    const landed = (await driver.getURL(step)).stdout.trim() || checked.url;
    const final = await checkPublicUrl(landed, lookup);
    if (!final.ok) {
      return respond(
        payload,
        runId,
        'refused',
        'The page sent the browser to an address that cannot be opened.',
        {
          reason: final.reason,
        },
      );
    }
    const title = (await driver.getTitle(step)).stdout.trim();
    const text = tidy(parseText((await driver.evaluate({ ...step, script: TEXT_SCRIPT })).stdout));
    const shotName = `${runId}/page.png`;
    const shotPath = path.join(config.artifactDir, shotName);
    await fs.mkdir(path.dirname(shotPath), { recursive: true });
    const shot = await driver.screenshot({ ...step, outputPath: shotPath });
    const paged = pageOf(text, page);
    const result: PublicReadPageResult = {
      url: final.url,
      title: title || new URL(final.url).hostname,
      text: paged.text,
      page: paged.page,
      pages: paged.pages,
      screenshot: shot.exitCode === 0 ? { ref: shotName } : null,
    };
    return respond(payload, runId, 'succeeded', 'Read the page.', result);
  } finally {
    await driver.closeSession(session).catch(() => undefined);
    await fs.rm(profilePath, { recursive: true, force: true }).catch(() => undefined);
  }
};
