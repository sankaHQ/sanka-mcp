import { execFile } from 'node:child_process';

import { readRecord, readString } from './tool-factories';
import { asErrorResult, readBinaryResponse, readContentDispositionFilename, ToolCallResult } from './types';

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_PDF_PAGE = 2147483647;

export const UPLOAD_MAX_FILES = 5;
// Base64 expands the files and must fit inside the HTTP MCP JSON body limit (16 MiB).
const UPLOAD_MAX_BYTES = 8 * 1024 * 1024;
const UPLOAD_MAX_BASE64_LENGTH = Math.ceil(UPLOAD_MAX_BYTES / 3) * 4;

export const supportAttachmentMime = (bytes: Buffer): string | undefined => {
  const header = bytes.subarray(0, 12);
  if (header.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (header.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a/.test(header.toString())) return 'image/gif';
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
};

const renderPdfPage = (bytes: Buffer, page: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const number = String(page);
    const child = execFile(
      'pdftocairo',
      [
        '-jpeg',
        '-jpegopt',
        'quality=90',
        '-scale-to',
        '1800',
        '-singlefile',
        '-f',
        number,
        '-l',
        number,
        '-',
        '-',
      ],
      {
        encoding: 'buffer',
        maxBuffer: MAX_IMAGE_BYTES,
        timeout: 10_000,
        killSignal: 'SIGKILL',
        // Use Alpine's libraries ahead of the container's glibc compatibility layer.
        env: { PATH: process.env['PATH'], LD_LIBRARY_PATH: '/usr/lib:/lib' },
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    // The process can exit before consuming stdin, for example on invalid input.
    child.stdin?.on('error', reject);
    child.stdin?.end(bytes);
  });

export const readSupportAttachment = async (
  response: Response,
  page: number,
): Promise<{ bytes: Buffer; mimeType: string; pdf: boolean; size: number } | { error: string }> => {
  const bytes = await readBinaryResponse(response, MAX_PDF_BYTES);
  if (!bytes) return { error: 'This attachment exceeds 25 MiB. Open it in the Sanka ticket.' };

  const mimeType = supportAttachmentMime(bytes);
  if (!mimeType) {
    return {
      error: 'MCP previews PDF, PNG, JPEG, GIF and WebP attachments. Open other files in the Sanka ticket.',
    };
  }
  if (mimeType !== 'application/pdf') {
    if (bytes.length > MAX_IMAGE_BYTES) {
      return { error: 'This image exceeds 4 MiB. Open it in the Sanka ticket.' };
    }
    return { bytes, mimeType, pdf: false, size: bytes.length };
  }
  try {
    const image = await renderPdfPage(bytes, page);
    if (!image.length) return { error: `No preview was produced for PDF page ${page}.` };
    return { bytes: image, mimeType: 'image/jpeg', pdf: true, size: bytes.length };
  } catch {
    return {
      error: `Could not render PDF page ${page}. Check the page number or open the PDF in the Sanka ticket.`,
    };
  }
};

// The `page` input of an attachment reader: a PDF page, default 1.
export const ATTACHMENT_PAGE_SCHEMA = {
  type: 'integer',
  minimum: 1,
  maximum: MAX_PDF_PAGE,
  description: 'PDF page, starting at 1 (default 1).',
};

export const readAttachmentPage = (value: unknown): number | ToolCallResult => {
  const page = value ?? 1;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > MAX_PDF_PAGE) {
    return asErrorResult('`page` must be a positive PDF page number.');
  }
  return page;
};

// A downloaded attachment as a tool result: the image itself, or one PDF page rendered as an image.
export const attachmentPreviewResult = async (
  response: Response,
  attachmentId: string,
  page: number,
  extra: Record<string, unknown> = {},
): Promise<ToolCallResult> => {
  const preview = await readSupportAttachment(response, page);
  if ('error' in preview) return asErrorResult(preview.error);
  const fileName =
    readContentDispositionFilename(response.headers.get('content-disposition')) ?? 'attachment';
  const message = preview.pdf ? `${fileName}, PDF page ${page}.` : fileName;
  return {
    content: [
      { type: 'text', text: message },
      { type: 'image', mimeType: preview.mimeType, data: preview.bytes.toString('base64') },
    ],
    structuredContent: {
      ...extra,
      attachment_id: attachmentId,
      file_name: fileName,
      size: preview.size,
      ...(preview.pdf ? { page } : undefined),
      message,
    },
  };
};

export type UploadAttachment = { fileName: string; bytes: Buffer; mimeType: string };

// The `attachments` input of a reply: original file bytes, never a path or a chat attachment name.
export const UPLOAD_ATTACHMENTS_SCHEMA = {
  type: 'array',
  minItems: 1,
  maxItems: UPLOAD_MAX_FILES,
  description: 'Optional PDF, PNG, JPEG, GIF or WebP files (8 MiB total before base64 encoding).',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['file_name', 'content_base64'],
    properties: {
      file_name: { type: 'string', minLength: 1, maxLength: 255 },
      content_base64: {
        type: 'string',
        minLength: 1,
        maxLength: UPLOAD_MAX_BASE64_LENGTH,
        description:
          'Original file bytes as base64 without a data URL prefix. A local path or chat attachment name alone cannot supply the bytes.',
      },
    },
  },
};

// The files of an `attachments` input, or why they cannot be sent.
export const readUploadAttachments = (value: unknown): UploadAttachment[] | string => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > UPLOAD_MAX_FILES) return 'Pass up to five attachments.';
  const files: UploadAttachment[] = [];
  let size = 0;
  for (const [index, input] of value.entries()) {
    const attachment = readRecord(input);
    const fileName = readString(attachment?.['file_name'])?.trim();
    if (
      !fileName ||
      fileName.length > 255 ||
      /[\p{Cc}/\\]/u.test(fileName) ||
      fileName === '.' ||
      fileName === '..'
    ) {
      return `Attachment ${index + 1} needs a file name without a path.`;
    }
    const encoded = readString(attachment?.['content_base64']);
    if (!encoded) return `Pass the original base64 bytes for "${fileName}".`;
    if (encoded.length > UPLOAD_MAX_BASE64_LENGTH) return 'Attachments must total at most 8 MiB.';
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.toString('base64') !== encoded) {
      return `"${fileName}" must contain valid base64 file data.`;
    }
    size += bytes.length;
    if (size > UPLOAD_MAX_BYTES) return 'Attachments must total at most 8 MiB.';
    const mimeType = supportAttachmentMime(bytes);
    if (!mimeType) return `"${fileName}" must be a PDF, PNG, JPEG, GIF or WebP file.`;
    files.push({ fileName, bytes, mimeType });
  }
  return files;
};
