import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startEgressProxy } from './egress-proxy';
import { checkPublicUrl, defaultLookup } from './public-address';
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
 * must be public (no private, loopback, link-local or metadata address), and every request the
 * browser makes goes through an egress proxy that only opens public https:// connections
 * (`egress-proxy.ts`). It returns the page's visible text cut into pages (`input.page` picks one)
 * and a reference to one screenshot, and discards both if the page moved while they were read.
 */

export type PublicReadPageResult = {
  url: string;
  title: string;
  text: string;
  page: number;
  pages: number;
  screenshot: { ref: string } | null;
};

export const PAGE_CHARS = 6000;
const MAX_PAGES = 20;
const OPEN_TIMEOUT_MS = 25000;
const STEP_TIMEOUT_MS = 8000;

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
  const proxy = await startEgressProxy({ lookup });
  const step = { session, profilePath, timeoutMs: STEP_TIMEOUT_MS };
  const shotName = `${runId}/page.png`;
  const shotPath = path.join(config.artifactDir, shotName);
  const moved = (reason: string): BrowserUseWorkerResponse =>
    respond(payload, runId, 'refused', 'The page sent the browser to an address that cannot be opened.', {
      reason,
    });
  try {
    const opened = await driver.open({
      session,
      profilePath,
      url: checked.url,
      headed: false,
      timeoutMs: OPEN_TIMEOUT_MS,
      proxy: proxy.url,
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
      return moved(final.reason);
    }
    const title = (await driver.getTitle(step)).stdout.trim();
    const text = tidy(parseText((await driver.evaluate({ ...step, script: TEXT_SCRIPT })).stdout));
    await fs.mkdir(path.dirname(shotPath), { recursive: true });
    const shot = await driver.screenshot({ ...step, outputPath: shotPath });
    // The page may have navigated while it was read: keep the read only if it stayed put.
    const after = (await driver.getURL(step)).stdout.trim();
    if (after !== landed) {
      await fs.rm(shotPath, { force: true });
      return moved('page_changed_while_read');
    }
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
    await proxy.close();
    await fs.rm(profilePath, { recursive: true, force: true }).catch(() => undefined);
  }
};
