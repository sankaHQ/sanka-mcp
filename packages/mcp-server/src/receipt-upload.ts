import { File } from 'node:buffer';
import { checkPublicUrl } from './browser-use-worker/public-address';
import { readRecord, readString } from './tool-factories';
import { readBinaryResponse, readContentDispositionFilename } from './types';

// Aligns with binary-upload-store.ts's 12 MiB base64 cap (9 MiB raw bytes).
export const MAX_RECEIPT_FILE_BYTES = 9 * 1024 * 1024;
const RECEIPT_FETCH_TIMEOUT_MS = 15_000;
const MAX_RECEIPT_REDIRECTS = 2;

const ALLOWED_RECEIPT_HOST_SUFFIXES = [
  '.oaiusercontent.com',
  '.chatgpt.com',
  '.openai.com',
  '.blob.core.windows.net',
];
const ALLOWED_RECEIPT_EXACT_HOSTS = new Set(['oaiusercontent.com', 'chatgpt.com', 'openai.com']);

const EXTENSION_BY_MIME: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/avif': '.avif',
  'text/csv': '.csv',
};

const MIME_BY_EXTENSION: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.csv': 'text/csv',
};

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis']);
const HEIF_BRANDS = new Set(['mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

/**
 * OpenAI ChatGPT `openai/fileParams` file object schema.
 * ChatGPT populates `download_url` and `file_id` (plus optional `file_name` and `mime_type`)
 * when a user attaches a receipt image or PDF in conversation.
 */
export const OPENAI_RECEIPT_FILE_SCHEMA = {
  type: 'object' as const,
  description:
    'Receipt image or PDF attached in the conversation (ChatGPT file parameter). When present, the server downloads the receipt bytes directly from the temporary host URL and uploads them to Sanka.',
  properties: {
    download_url: { type: 'string', minLength: 1 },
    file_id: { type: 'string', minLength: 1 },
    mime_type: { type: 'string' },
    file_name: { type: 'string' },
  },
  required: ['download_url', 'file_id'],
  additionalProperties: false,
};

export type ResolvedReceiptFile =
  | {
      ok: true;
      file: File;
      filename: string;
      mimeType: string;
      byteLength: number;
    }
  | {
      ok: false;
      error: string;
    };

export const isAllowedReceiptDownloadHost = (hostname: string): boolean => {
  const normalized = hostname.replace(/\.$/, '').toLowerCase();
  if (!normalized) return false;
  return (
    ALLOWED_RECEIPT_EXACT_HOSTS.has(normalized) ||
    ALLOWED_RECEIPT_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  );
};

export const detectReceiptMimeType = (bytes: Buffer): string | undefined => {
  if (bytes.byteLength < 4) return undefined;
  const header = bytes.subarray(0, 12);
  if (bytes.byteLength >= 5 && header.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (bytes.byteLength >= 8 && header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a')
    return 'image/png';
  if (header.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.byteLength >= 6 && /^GIF8[79]a/.test(header.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (
    bytes.byteLength >= 12 &&
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.byteLength >= 12 && header.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = header.subarray(8, 12).toString('ascii').toLowerCase();
    if (HEIC_BRANDS.has(brand)) return 'image/heic';
    if (HEIF_BRANDS.has(brand)) return 'image/heif';
    if (AVIF_BRANDS.has(brand)) return 'image/avif';
  }
  return undefined;
};

const normalizeMime = (value: string | undefined): string | undefined => {
  const base = value?.split(';')[0]?.trim().toLowerCase();
  return base || undefined;
};

const mimeFromFilename = (filename: string | undefined): string | undefined => {
  if (!filename) return undefined;
  const match = /\.[a-z0-9]+$/i.exec(filename.trim());
  return match ? MIME_BY_EXTENSION[match[0].toLowerCase()] : undefined;
};

const sanitizeReceiptFilename = (
  rawName: string | undefined,
  fallbackId: string,
  mimeType: string,
): string => {
  const leaf = (rawName ?? '')
    .trim()
    .split(/[/\\]/)
    .pop()
    ?.replace(/[\x00-\x1f\x7f]+/g, '-')
    .trim();
  const base =
    leaf && leaf !== '.' && leaf !== '..' ?
      leaf
    : `receipt-${fallbackId.replace(/[^a-zA-Z0-9_-]/g, '') || 'file'}`;
  const ext = EXTENSION_BY_MIME[mimeType];
  if (ext && !/\.[a-z0-9]{2,5}$/i.test(base)) {
    return `${base}${ext}`;
  }
  return base;
};

const looksLikeHtml = (bytes: Buffer): boolean => {
  const prefix = bytes.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
  return prefix.startsWith('<!doctype html') || prefix.startsWith('<html');
};

const validateReceiptDownloadUrl = async (
  rawUrl: string,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: '`receipt_file.download_url` must be a valid HTTPS URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: '`receipt_file.download_url` must use HTTPS.' };
  }
  if (!isAllowedReceiptDownloadHost(parsed.hostname)) {
    return {
      ok: false,
      error:
        'Receipt download URL host is not an allowed ChatGPT file host. Pass a ChatGPT-attached receipt file or upload base64 bytes instead.',
    };
  }
  const checked = await checkPublicUrl(parsed.toString());
  if (!checked.ok) {
    return {
      ok: false,
      error: `Receipt download URL was rejected (${checked.reason}).`,
    };
  }
  return { ok: true, url: checked.url };
};

const fetchAllowedReceiptResponse = async (
  initialUrl: string,
): Promise<{ ok: true; response: Response } | { ok: false; error: string }> => {
  let currentUrl = initialUrl;
  for (let redirects = 0; redirects <= MAX_RECEIPT_REDIRECTS; redirects += 1) {
    const validated = await validateReceiptDownloadUrl(currentUrl);
    if (!validated.ok) return validated;

    let response: Response;
    try {
      response = await fetch(validated.url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(RECEIPT_FETCH_TIMEOUT_MS),
      });
    } catch {
      return {
        ok: false,
        error: 'Could not download the attached receipt file. Re-attach the receipt and try again.',
      };
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || redirects === MAX_RECEIPT_REDIRECTS) {
        return { ok: false, error: 'Receipt file download redirected too many times.' };
      }
      try {
        currentUrl = new URL(location, validated.url).toString();
      } catch {
        return { ok: false, error: 'Receipt file download returned an invalid redirect URL.' };
      }
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      return {
        ok: false,
        error: `Receipt file download failed with HTTP ${response.status}. The temporary file link may have expired; re-attach the receipt and try again.`,
      };
    }

    return { ok: true, response };
  }
  return { ok: false, error: 'Receipt file download could not be completed.' };
};

const parseBase64Content = (raw: string): { data: string; mimeType?: string } => {
  const dataUrlMatch = /^data:([^;,]+)?;base64,([\s\S]+)$/i.exec(raw.trim());
  if (dataUrlMatch) {
    const mimeType = dataUrlMatch[1]?.trim();
    return {
      data: (dataUrlMatch[2] || '').replace(/\s+/g, ''),
      ...(mimeType ? { mimeType } : undefined),
    };
  }
  return { data: raw.replace(/\s+/g, '') };
};

const resolveUploadedReceiptParam = async (
  receiptFile: Record<string, unknown>,
  explicitFilename: string | undefined,
  explicitMimeType: string | undefined,
): Promise<ResolvedReceiptFile> => {
  const downloadUrl = readString(receiptFile['download_url']);
  const fileId = readString(receiptFile['file_id']);
  if (!downloadUrl || !fileId) {
    return { ok: false, error: '`receipt_file` requires both `download_url` and `file_id`.' };
  }

  const fetched = await fetchAllowedReceiptResponse(downloadUrl);
  if (!fetched.ok) return fetched;

  const bytes = await readBinaryResponse(fetched.response, MAX_RECEIPT_FILE_BYTES);
  if (!bytes) {
    return {
      ok: false,
      error: `Receipt file exceeds the ${Math.floor(
        MAX_RECEIPT_FILE_BYTES / (1024 * 1024),
      )} MiB upload limit.`,
    };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, error: 'Attached receipt file is empty.' };
  }

  const rawName =
    explicitFilename ??
    readString(receiptFile['file_name']) ??
    readContentDispositionFilename(fetched.response.headers.get('content-disposition'));
  const declaredMime =
    normalizeMime(explicitMimeType) ??
    normalizeMime(readString(receiptFile['mime_type'])) ??
    normalizeMime(fetched.response.headers.get('content-type') ?? undefined) ??
    mimeFromFilename(rawName);
  const detectedMime = detectReceiptMimeType(bytes);

  let mimeType = detectedMime;
  if (!mimeType && declaredMime === 'text/csv' && !looksLikeHtml(bytes)) {
    mimeType = 'text/csv';
  }
  if (!mimeType) {
    return {
      ok: false,
      error:
        'Unsupported receipt file format. Upload a PDF, PNG, JPEG, WebP, GIF, HEIC, HEIF, AVIF, or CSV receipt.',
    };
  }

  const filename = sanitizeReceiptFilename(rawName, fileId, mimeType);
  const file = new File([bytes], filename, { type: mimeType });
  return { ok: true, file, filename, mimeType, byteLength: bytes.byteLength };
};

/**
 * Resolves a receipt attachment from either a ChatGPT `receipt_file` file parameter
 * or a direct `filename` + `content_base64` payload.
 */
export const resolveReceiptFileFromArgs = async (
  args: Record<string, unknown> | undefined,
): Promise<ResolvedReceiptFile> => {
  const explicitFilename = readString(args?.['filename']);
  const explicitMimeType = readString(args?.['mime_type']);
  const receiptFile = readRecord(args?.['receipt_file']);

  if (receiptFile) {
    return resolveUploadedReceiptParam(receiptFile, explicitFilename, explicitMimeType);
  }

  const contentBase64 = readString(args?.['content_base64']);
  if (!explicitFilename && !contentBase64) {
    return {
      ok: false,
      error:
        'Provide either `receipt_file` (an attached receipt image/PDF) or both `filename` and `content_base64`.',
    };
  }
  if (!explicitFilename) {
    return { ok: false, error: '`filename` is required when uploading `content_base64`.' };
  }
  if (!contentBase64) {
    return { ok: false, error: '`content_base64` is required when `receipt_file` is not provided.' };
  }

  const parsed = parseBase64Content(contentBase64);
  if (!parsed.data) {
    return { ok: false, error: '`content_base64` must not be empty.' };
  }
  const bytes = Buffer.from(parsed.data, 'base64');
  if (bytes.byteLength === 0) {
    return { ok: false, error: '`content_base64` could not be decoded into non-empty file bytes.' };
  }
  if (bytes.byteLength > MAX_RECEIPT_FILE_BYTES) {
    return {
      ok: false,
      error: `Receipt file exceeds the ${Math.floor(
        MAX_RECEIPT_FILE_BYTES / (1024 * 1024),
      )} MiB upload limit.`,
    };
  }

  const mimeType =
    normalizeMime(explicitMimeType) ??
    normalizeMime(parsed.mimeType) ??
    detectReceiptMimeType(bytes) ??
    mimeFromFilename(explicitFilename) ??
    'application/octet-stream';
  const file = new File([bytes], explicitFilename, { type: mimeType });
  return { ok: true, file, filename: explicitFilename, mimeType, byteLength: bytes.byteLength };
};
