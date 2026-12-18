import type { TFunction } from 'i18next';
import apiClient, { ApiError } from './client';

/** What a content file holds: one rallye, one station or one task. */
export type ContentKind = 'rallye' | 'station' | 'challenge';

/** What a content file holds, told before anything is created. */
export interface ContentPreview {
  kind: ContentKind;
  title: Record<string, string>;
  stations: number;
  challenges: number;
  images: number;
  languages: string[];
  languages_not_enabled: string[];
}

/** The content an import created: `id` is a rallye, a station or a task. */
export interface ContentImportResult {
  kind: ContentKind;
  id: string;
}

/** A downloaded content file: the ZIP and the name the API sends for it. */
export interface ContentDownload {
  blob: Blob;
  fileName: string;
}

// The file name of `Content-Disposition`, in the quoted form the API writes.
// Nothing else of the header is read.
const FILE_NAME_IN_DISPOSITION = /filename="([^"]+)"/;

function fileNameFromDisposition(disposition: unknown): string {
  if (typeof disposition !== 'string') return '';
  return FILE_NAME_IN_DISPOSITION.exec(disposition)?.[1] ?? '';
}

/**
 * Downloads the content file of one item as a ZIP. The file name comes from
 * the API, in `Content-Disposition`, so the person gets the name it picked.
 */
export async function exportContent(
  orgSlug: string,
  kind: ContentKind,
  id: string,
): Promise<ContentDownload> {
  const response = await apiClient.get<Blob>(`/api/orgs/${orgSlug}/${kind}s/${id}/export`, {
    responseType: 'blob',
  });
  return { blob: response.data, fileName: fileNameFromDisposition(response.headers?.['content-disposition']) };
}

function contentFileForm(file: File): FormData {
  const form = new FormData();
  form.append('file', file);
  return form;
}

/** Reads what a content file holds. Writes nothing. */
export async function previewContentImport(orgSlug: string, file: File): Promise<ContentPreview> {
  const { data } = await apiClient.post<ContentPreview>(
    `/api/orgs/${orgSlug}/content/import/preview`,
    contentFileForm(file),
  );
  return data;
}

/** Imports a content file as new content of the organization. */
export async function importContent(orgSlug: string, file: File): Promise<ContentImportResult> {
  const { data } = await apiClient.post<ContentImportResult>(
    `/api/orgs/${orgSlug}/content/import`,
    contentFileForm(file),
  );
  return data;
}

// The known parts of a place in content.json, as keys under transfer.parts.
const PATH_PARTS = [
  'rallye',
  'station',
  'stations',
  'challenge',
  'challenges',
  'title',
  'description',
  'instructions',
  'tips',
  'header',
  'links',
  'label',
  'url',
  'scoring_rules',
  'challenge_type',
  'time_estimate_minutes',
  'suggested_solution',
  'address',
  'location_lat',
  'location_lng',
  'title_image',
] as const;
type PathPart = (typeof PATH_PARTS)[number];

/**
 * The place a refusal names, in words, or null when it is not simple. The raw
 * path stays away from the person, but a known place in words tells them which
 * content is broken. Numbers become positions.
 */
export function contentPathInWords(path: unknown, t: TFunction): string | null {
  if (typeof path !== 'string' || !path) return null;
  const parts: string[] = [];
  for (const raw of path.split('.')) {
    // A position follows its noun: "Station 2", not "Station, 2".
    if (/^\d+$/.test(raw)) {
      if (parts.length === 0) return null;
      parts[parts.length - 1] = `${parts[parts.length - 1]} ${parseInt(raw, 10) + 1}`;
      continue;
    }
    if (!PATH_PARTS.includes(raw as PathPart)) return null;
    parts.push(t(`transfer.parts.${raw}`));
  }
  return parts.join(', ');
}

// The version of the file format that is read here.
const CONTENT_VERSION = 1;

// Every refusal of the content routes has its own sentence, by error code. The
// statuses without a code follow: 413 of a proxy, 429 of the rate limit and a
// lost connection.
export function contentImportErrorKey(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  switch (err.errorCode) {
    case 'CONTENT_FILE_TOO_LARGE':
      return 'transfer.errors.fileTooLarge';
    case 'CONTENT_FILE_NOT_ZIP':
      return 'transfer.errors.notZip';
    case 'CONTENT_FILE_UNKNOWN_FORMAT':
      // Only a number is safe to say: the field comes from the file. A file of
      // another format can carry the version read here, so only a higher one counts.
      return typeof err.payload.version === 'number' && err.payload.version > CONTENT_VERSION
        ? 'transfer.errors.unknownVersion'
        : 'transfer.errors.unknownFormat';
    case 'CONTENT_FILE_UNSAFE':
      return 'transfer.errors.unsafe';
    case 'CONTENT_FILE_INVALID':
      return 'transfer.errors.invalid';
    case 'CONTENT_FILE_IMAGE':
      return 'transfer.errors.image';
    default:
      if (err.status === 413) return 'transfer.errors.fileTooLarge';
      if (err.status === 429) return 'transfer.errors.rateLimited';
      if (err.status === 0) return 'transfer.errors.connection';
      return null;
  }
}

/** The sentence for a refused preview or import, in the interface language. */
export function contentImportErrorMessage(err: unknown, t: TFunction): string {
  const key = contentImportErrorKey(err);
  if (!key) return t('transfer.errors.failed');
  if (key === 'transfer.errors.invalid') {
    const place = err instanceof ApiError ? contentPathInWords(err.payload.path, t) : null;
    if (place) return t('transfer.errors.invalidPlace', { place });
  }
  if (key === 'transfer.errors.unknownVersion' && err instanceof ApiError) {
    return t(key, { version: err.payload.version });
  }
  return t(key);
}

// An export fails too large, with content a file cannot carry, or without its
// file: the rate limit, a lost connection or anything else. Every message names what to do.
export function contentExportErrorMessage(err: unknown, t: TFunction): string {
  if (err instanceof ApiError) {
    if (err.errorCode === 'CONTENT_TRANSFER_TOO_LARGE' || err.status === 413) {
      return t('transfer.export.tooLarge');
    }
    if (err.errorCode === 'CONTENT_TRANSFER_INVALID') return t('transfer.export.invalid');
    if (err.status === 429) return t('transfer.export.rateLimited');
    if (err.status === 0) return t('transfer.export.connection');
  }
  return t('transfer.export.failed');
}
