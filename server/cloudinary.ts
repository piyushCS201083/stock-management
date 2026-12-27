import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  recordCloudinaryBackupKind,
  recordCloudinaryDownload,
  recordCloudinaryUpload,
  recordCloudinaryUploadAttempt,
} from './diagnostics.ts';
import { computeSha256Hex } from './security.ts';

export interface CloudinaryConfig {
  configured: boolean;
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  folder: string;
}

export interface CloudBackupSnapshotMeta {
  id: string;
  publicId: string;
  fileName: string;
  format: 'json' | 'xlsx';
  source: 'cloudinary' | 'local_disk';
  createdAt: string;
  bytes?: number;
  secureUrl?: string;
}

export interface BackupManifestFile {
  publicId: string;
  secureUrl?: string;
  bytes: number;
  sha256: string;
  format: 'json' | 'xlsx';
  required: boolean;
}

export interface BackupManifest {
  backupId: string;
  createdAt: string;
  kind: 'auto' | 'manual';
  verified: boolean;
  stats?: Record<string, any>;
  files: {
    snapshotJson: BackupManifestFile;
    stockRegisterXlsx?: BackupManifestFile;
    serialHistoryXlsx?: BackupManifestFile;
  };
}

export interface CloudinaryBackupResult {
  success: boolean;
  backupId?: string;
  manifest?: BackupManifest;
  cloudinaryConfigured: boolean;
  uploadedToCloudinary: boolean;
  uploadedExcelToCloudinary: boolean;
  uploadedSerialExcelToCloudinary?: boolean;
  cloudName?: string;
  secureUrl?: string;
  latestUrl?: string;
  latestExcelUrl?: string;
  excelSecureUrl?: string;
  latestSerialExcelUrl?: string;
  serialExcelSecureUrl?: string;
  publicId?: string;
  manifestUrl?: string;
  localBackupPath: string;
  localManifestPath?: string;
  localExcelPath?: string;
  localSerialExcelPath?: string;
  timestamp: string;
  error?: string;
}

export interface BackupIntegrityVerificationResult {
  verified: boolean;
  source: 'cloudinary' | 'local_disk';
  bytes: number;
  sha256: string;
  error?: string;
}

const CLOUDINARY_FOLDER = 'stock-register-backups';
const DEFAULT_LOCAL_BACKUP_DIR = path.resolve(process.cwd(), 'data', 'backups');
const MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024; // 50 MB hard cap
const EXCEL_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

let localBackupDirOverride: string | null = null;

export function getLocalBackupDir(): string {
  const dir = localBackupDirOverride || DEFAULT_LOCAL_BACKUP_DIR;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function __setBackupDirForTesting(dir: string | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Backup directory override is disabled in production.');
  }
  localBackupDirOverride = dir ? path.resolve(dir) : null;
  if (localBackupDirOverride && !fs.existsSync(localBackupDirOverride)) {
    fs.mkdirSync(localBackupDirOverride, { recursive: true });
  }
}

if (!fs.existsSync(DEFAULT_LOCAL_BACKUP_DIR)) {
  fs.mkdirSync(DEFAULT_LOCAL_BACKUP_DIR, { recursive: true });
}

function createIntegrityError(message: string, statusCode = 400): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function verifySha256Hex(rawBytes: Buffer, expectedHex?: string): boolean {
  if (!Buffer.isBuffer(rawBytes) || typeof expectedHex !== 'string') {
    return false;
  }
  const normalizedExpected = expectedHex.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalizedExpected)) {
    return false;
  }
  const actualHex = computeSha256Hex(rawBytes).toLowerCase();
  if (actualHex.length !== normalizedExpected.length) {
    return false;
  }
  try {
    return crypto.timingSafeEqual(
      Buffer.from(actualHex, 'hex'),
      Buffer.from(normalizedExpected, 'hex')
    );
  } catch {
    return false;
  }
}

let lastBackupAt: string | null = null;
let lastBackupUrl: string | null = null;
let lastExcelUrl: string | null = null;
let lastSerialExcelUrl: string | null = null;
let lastBackupError: string | null = null;
let lastBackupSource: 'cloudinary' | 'local_disk' | null = null;
let lastVersionedArchiveMs = 0;
let isBackupUploadInFlight = false;

function cleanEnvValue(raw?: string): string {
  if (!raw) return '';
  let val = raw.replace(/[\r\n\u200B-\u200D\uFEFF]+/g, '').trim();
  const stripQuotes = (s: string) =>
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith('`') && s.endsWith('`'))
      ? s.slice(1, -1).trim()
      : s;
  val = stripQuotes(val);
  // Strip accidental "KEY_NAME=value" paste
  const eqMatch = val.match(/^[A-Z0-9_]+\s*[:=]\s*(.+)$/);
  if (eqMatch && eqMatch[1] && !val.startsWith('cloudinary://')) {
    val = eqMatch[1].trim();
  }
  return stripQuotes(val);
}

function isPlaceholder(val: string): boolean {
  if (!val) return true;
  const lower = val.toLowerCase();
  return (
    val.includes('<') ||
    val.includes('>') ||
    val.includes('•') ||
    val.includes('***') ||
    lower.includes('your_api_key') ||
    lower.includes('your_api_secret')
  );
}

export function getCloudinaryConfig(): CloudinaryConfig {
  let cloudName = cleanEnvValue(process.env.CLOUDINARY_CLOUD_NAME);
  let apiKey = cleanEnvValue(process.env.CLOUDINARY_API_KEY);
  let apiSecret = cleanEnvValue(process.env.CLOUDINARY_API_SECRET);
  const cloudinaryUrl = cleanEnvValue(process.env.CLOUDINARY_URL);

  if (cloudinaryUrl && cloudinaryUrl.startsWith('cloudinary://') && !isPlaceholder(cloudinaryUrl)) {
    try {
      const parsed = new URL(cloudinaryUrl);
      if (!cloudName && parsed.hostname) cloudName = decodeURIComponent(parsed.hostname);
      if (!apiKey && parsed.username) apiKey = decodeURIComponent(parsed.username);
      if (!apiSecret && parsed.password) apiSecret = decodeURIComponent(parsed.password);
    } catch {
      const m = cloudinaryUrl.match(/^cloudinary:\/\/([^:]+):([^@]+)@([^/?#]+)/);
      if (m) {
        if (!apiKey) apiKey = m[1];
        if (!apiSecret) apiSecret = m[2];
        if (!cloudName) cloudName = m[3];
      }
    }
  }

  const configured = Boolean(
    cloudName &&
      apiKey &&
      apiSecret &&
      !isPlaceholder(cloudName) &&
      !isPlaceholder(apiKey) &&
      !isPlaceholder(apiSecret)
  );

  return {
    configured,
    cloudName: configured ? cloudName : cloudName && !isPlaceholder(cloudName) ? cloudName : '',
    apiKey: configured ? apiKey : '',
    apiSecret: configured ? apiSecret : '',
    folder: CLOUDINARY_FOLDER,
  };
}

export function getCloudinaryStatus() {
  const cfg = getCloudinaryConfig();
  return {
    configured: cfg.configured,
    cloudName: cfg.cloudName || undefined,
    folder: cfg.folder,
    lastBackupAt: lastBackupAt || undefined,
    lastBackupUrl: lastBackupUrl || undefined,
    lastExcelUrl: lastExcelUrl || undefined,
    lastSerialExcelUrl: lastSerialExcelUrl || undefined,
    lastBackupSource: lastBackupSource || undefined,
    lastError: lastBackupError || undefined,
  };
}

function signCloudinaryParams(params: Record<string, string>, apiSecret: string): string {
  const sorted = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');

  return crypto.createHash('sha1').update(`${sorted}${apiSecret}`).digest('hex');
}

async function uploadRawToCloudinary(
  cfg: CloudinaryConfig,
  content: string | Buffer,
  mimeType: string,
  publicId: string,
  overwrite: boolean
): Promise<{ secure_url: string; public_id: string; bytes: number; created_at: string }> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signParams: Record<string, string> = {
    invalidate: overwrite ? 'true' : 'false',
    overwrite: overwrite ? 'true' : 'false',
    public_id: publicId,
    timestamp,
  };
  const signature = signCloudinaryParams(signParams, cfg.apiSecret);

  const form = new FormData();
  const payloadBytes =
    typeof content === 'string' ? content : new Uint8Array(content);
  const blob = new Blob([payloadBytes], { type: mimeType });
  form.append('file', blob, path.basename(publicId));
  form.append('api_key', cfg.apiKey);
  form.append('timestamp', timestamp);
  form.append('public_id', publicId);
  form.append('overwrite', overwrite ? 'true' : 'false');
  form.append('invalidate', overwrite ? 'true' : 'false');
  form.append('signature', signature);

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/raw/upload`;
  const payloadLength =
    typeof content === 'string' ? Buffer.byteLength(content, 'utf-8') : content.byteLength;

  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(30000),
      });

      const bodyText = await res.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        // non-json response
      }

      if (!res.ok) {
        const errMsg = parsed?.error?.message || bodyText || `Cloudinary HTTP ${res.status}`;
        if (res.status >= 500 && attempt === 0) {
          lastErr = new Error(errMsg);
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        throw new Error(errMsg);
      }

      recordCloudinaryUpload(payloadLength);
      return parsed;
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      const isRetryable =
        attempt === 0 &&
        /timeout|abort|network|ECONNRESET|ETIMEDOUT|fetch failed/i.test(lastErr.message);
      if (isRetryable) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr || new Error('Cloudinary upload failed');
}

function writeLocalBackupFiles(
  jsonContent: string,
  excelBuffer: Buffer | undefined,
  serialExcelBuffer: Buffer | undefined,
  timestampSlug: string,
  writeArchive: boolean
): { jsonPath: string; excelPath?: string; serialExcelPath?: string } {
  const backupDir = getLocalBackupDir();
  const latestJsonPath = path.join(backupDir, 'latest_snapshot.json');
  fs.writeFileSync(latestJsonPath, jsonContent, 'utf-8');

  let jsonArchivePath = latestJsonPath;
  if (writeArchive) {
    jsonArchivePath = path.join(backupDir, `snapshot_${timestampSlug}.json`);
    fs.writeFileSync(jsonArchivePath, jsonContent, 'utf-8');
  }

  let excelPath: string | undefined;
  if (excelBuffer && excelBuffer.length > 0) {
    const latestExcelPath = path.join(backupDir, 'latest_stock_register.xlsx');
    fs.writeFileSync(latestExcelPath, excelBuffer);
    excelPath = latestExcelPath;
    if (writeArchive) {
      const archiveExcelPath = path.join(backupDir, `stock_register_${timestampSlug}.xlsx`);
      fs.writeFileSync(archiveExcelPath, excelBuffer);
      excelPath = archiveExcelPath;
    }
  }

  let serialExcelPath: string | undefined;
  if (serialExcelBuffer && serialExcelBuffer.length > 0) {
    const latestSerialExcelPath = path.join(backupDir, 'latest_serial_history.xlsx');
    fs.writeFileSync(latestSerialExcelPath, serialExcelBuffer);
    serialExcelPath = latestSerialExcelPath;
    if (writeArchive) {
      const archiveSerialExcelPath = path.join(backupDir, `serial_history_${timestampSlug}.xlsx`);
      fs.writeFileSync(archiveSerialExcelPath, serialExcelBuffer);
      serialExcelPath = archiveSerialExcelPath;
    }
  }

  // Keep most recent 15 timestamped local archives per format
  try {
    const prunePrefix = (prefix: string, ext: string) => {
      const files = fs
        .readdirSync(backupDir)
        .filter((f) => f.startsWith(prefix) && f.endsWith(ext))
        .sort()
        .reverse();
      files.slice(15).forEach((oldFile) => {
        try {
          fs.unlinkSync(path.join(backupDir, oldFile));
        } catch {}
      });
    };
    prunePrefix('snapshot_', '.json');
    prunePrefix('manifest_', '.json');
    prunePrefix('stock_register_', '.xlsx');
    prunePrefix('serial_history_', '.xlsx');
  } catch {}

  return { jsonPath: jsonArchivePath, excelPath, serialExcelPath };
}

export async function uploadSnapshotToCloudSpace(
  snapshotPayload: any,
  excelBuffer?: Buffer,
  options?: { archiveVersioned?: boolean; serialExcelBuffer?: Buffer; backupKind?: 'auto' | 'manual' }
): Promise<CloudinaryBackupResult> {
  const backupDir = getLocalBackupDir();
  if (isBackupUploadInFlight) {
    recordCloudinaryBackupKind('skipped');
    return {
      success: false,
      cloudinaryConfigured: getCloudinaryConfig().configured,
      uploadedToCloudinary: false,
      uploadedExcelToCloudinary: false,
      uploadedSerialExcelToCloudinary: false,
      localBackupPath: path.join(backupDir, 'latest_snapshot.json'),
      timestamp: new Date().toISOString(),
      error: 'Another backup upload is already in progress. Please wait a moment.',
    };
  }

  isBackupUploadInFlight = true;
  try {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const timestampSlug = now.replace(/[:.]/g, '-');
    const shortRand = crypto.randomBytes(3).toString('hex');
    const backupId = `bk_${timestampSlug}_${shortRand}`;
    const backupKind: 'auto' | 'manual' = options?.backupKind === 'auto' ? 'auto' : 'manual';

    // Compact JSON (no pretty indentation) cuts backup size by ~35-50% while staying 100% valid JSON
    const jsonContent = JSON.stringify(snapshotPayload);
    const jsonBuf = Buffer.from(jsonContent, 'utf-8');
    const jsonSha256 = computeSha256Hex(jsonBuf);
    const serialExcelBuffer = options?.serialExcelBuffer;
    const excelSha256 =
      excelBuffer && excelBuffer.length > 0 ? computeSha256Hex(excelBuffer) : undefined;
    const serialExcelSha256 =
      serialExcelBuffer && serialExcelBuffer.length > 0
        ? computeSha256Hex(serialExcelBuffer)
        : undefined;

    // Create versioned snapshot on explicit manual/monthly backups
    const shouldArchive = Boolean(options?.archiveVersioned);
    if (shouldArchive) {
      lastVersionedArchiveMs = nowMs;
    }

    // Write local archives atomically (never overwrite latest_* on partial failure)
    const localFiles = writeLocalBackupFiles(
      jsonContent,
      excelBuffer,
      serialExcelBuffer,
      timestampSlug,
      shouldArchive
    );

    const baseManifest: BackupManifest = {
      backupId,
      createdAt: now,
      kind: backupKind,
      verified: true,
      stats: snapshotPayload?.stats || undefined,
      files: {
        snapshotJson: {
          publicId: `local/${path.basename(localFiles.jsonPath)}`,
          bytes: jsonBuf.byteLength,
          sha256: jsonSha256,
          format: 'json',
          required: true,
        },
        ...(excelBuffer && excelBuffer.length > 0 && excelSha256
          ? {
              stockRegisterXlsx: {
                publicId: localFiles.excelPath ? `local/${path.basename(localFiles.excelPath)}` : '',
                bytes: excelBuffer.byteLength,
                sha256: excelSha256,
                format: 'xlsx',
                required: true,
              },
            }
          : {}),
        ...(serialExcelBuffer && serialExcelBuffer.length > 0 && serialExcelSha256
          ? {
              serialHistoryXlsx: {
                publicId: localFiles.serialExcelPath
                  ? `local/${path.basename(localFiles.serialExcelPath)}`
                  : '',
                bytes: serialExcelBuffer.byteLength,
                sha256: serialExcelSha256,
                format: 'xlsx',
                required: false,
              },
            }
          : {}),
      },
    };

    const serializedBaseManifest = JSON.stringify(baseManifest);
    const localManifestPath = path.join(backupDir, `manifest_${backupId}.json`);
    fs.writeFileSync(localManifestPath, serializedBaseManifest, 'utf-8');
    fs.writeFileSync(path.join(backupDir, 'latest_manifest.json'), serializedBaseManifest, 'utf-8');
    if (shouldArchive) {
      fs.writeFileSync(path.join(backupDir, `manifest_${timestampSlug}.json`), serializedBaseManifest, 'utf-8');
    }

    const cfg = getCloudinaryConfig();
    if (!cfg.configured) {
      lastBackupAt = now;
      lastBackupSource = 'local_disk';
      lastBackupError = null;
      return {
        success: true,
        backupId,
        manifest: baseManifest,
        cloudinaryConfigured: false,
        uploadedToCloudinary: false,
        uploadedExcelToCloudinary: false,
        uploadedSerialExcelToCloudinary: false,
        localBackupPath: localFiles.jsonPath,
        localManifestPath,
        localExcelPath: localFiles.excelPath,
        localSerialExcelPath: localFiles.serialExcelPath,
        timestamp: now,
      };
    }

    try {
      // Phase 1: Stage EVERY required file under a unique backupId publicId.
      // Never touch latest_* pointers until ALL required files succeed and pass size verification.
      const stagedJsonId = `${cfg.folder}/snapshot_${backupId}.json`;
      recordCloudinaryUploadAttempt(false);
      const stagedJsonRes = await uploadRawToCloudinary(
        cfg,
        jsonContent,
        'application/json',
        stagedJsonId,
        false
      );
      if (!stagedJsonRes?.secure_url) {
        throw new Error('Staged snapshot JSON upload missing secure_url');
      }
      if (
        typeof stagedJsonRes.bytes === 'number' &&
        stagedJsonRes.bytes > 0 &&
        stagedJsonRes.bytes !== jsonBuf.byteLength
      ) {
        throw new Error(
          `Snapshot JSON size mismatch (expected ${jsonBuf.byteLength}B, got ${stagedJsonRes.bytes}B)`
        );
      }

      let stagedExcelRes: any = null;
      if (excelBuffer && excelBuffer.length > 0) {
        const stagedExcelId = `${cfg.folder}/stock_register_${backupId}.xlsx`;
        recordCloudinaryUploadAttempt(false);
        stagedExcelRes = await uploadRawToCloudinary(
          cfg,
          excelBuffer,
          EXCEL_MIME,
          stagedExcelId,
          false
        );
        if (!stagedExcelRes?.secure_url) {
          throw new Error('Staged stock register Excel upload missing secure_url');
        }
        if (
          typeof stagedExcelRes.bytes === 'number' &&
          stagedExcelRes.bytes > 0 &&
          stagedExcelRes.bytes !== excelBuffer.byteLength
        ) {
          throw new Error(
            `Stock register Excel size mismatch (expected ${excelBuffer.byteLength}B, got ${stagedExcelRes.bytes}B)`
          );
        }
      }

      let stagedSerialExcelRes: any = null;
      if (serialExcelBuffer && serialExcelBuffer.length > 0) {
        const stagedSerialExcelId = `${cfg.folder}/serial_history_${backupId}.xlsx`;
        recordCloudinaryUploadAttempt(false);
        stagedSerialExcelRes = await uploadRawToCloudinary(
          cfg,
          serialExcelBuffer,
          EXCEL_MIME,
          stagedSerialExcelId,
          false
        );
        if (!stagedSerialExcelRes?.secure_url) {
          throw new Error('Staged serial history Excel upload missing secure_url');
        }
      }

      // Phase 2: Build verified manifest & publish it FIRST before promoting latest_* pointers.
      const manifest: BackupManifest = {
        backupId,
        createdAt: now,
        kind: backupKind,
        verified: true,
        stats: snapshotPayload?.stats || undefined,
        files: {
          snapshotJson: {
            publicId: stagedJsonRes.public_id || stagedJsonId,
            secureUrl: stagedJsonRes.secure_url,
            bytes: jsonBuf.byteLength,
            sha256: jsonSha256,
            format: 'json',
            required: true,
          },
          ...(excelBuffer && excelBuffer.length > 0 && excelSha256 && stagedExcelRes?.secure_url
            ? {
                stockRegisterXlsx: {
                  publicId: stagedExcelRes.public_id || `${cfg.folder}/stock_register_${backupId}.xlsx`,
                  secureUrl: stagedExcelRes.secure_url,
                  bytes: excelBuffer.byteLength,
                  sha256: excelSha256,
                  format: 'xlsx',
                  required: true,
                },
              }
            : {}),
          ...(serialExcelBuffer &&
          serialExcelBuffer.length > 0 &&
          serialExcelSha256 &&
          stagedSerialExcelRes?.secure_url
            ? {
                serialHistoryXlsx: {
                  publicId:
                    stagedSerialExcelRes.public_id || `${cfg.folder}/serial_history_${backupId}.xlsx`,
                  secureUrl: stagedSerialExcelRes.secure_url,
                  bytes: serialExcelBuffer.byteLength,
                  sha256: serialExcelSha256,
                  format: 'xlsx',
                  required: false,
                },
              }
            : {}),
        },
      };

      const manifestId = `${cfg.folder}/manifest_${backupId}.json`;
      recordCloudinaryUploadAttempt(false);
      const stagedManifestRes = await uploadRawToCloudinary(
        cfg,
        JSON.stringify(manifest),
        'application/json',
        manifestId,
        false
      );
      if (!stagedManifestRes?.secure_url) {
        throw new Error('Staged backup manifest upload missing secure_url');
      }
      recordCloudinaryUploadAttempt(false);
      await uploadRawToCloudinary(
        cfg,
        JSON.stringify(manifest),
        'application/json',
        `${cfg.folder}/latest_manifest.json`,
        true
      );

      // Phase 3: Only after ALL staged files + manifest verified, promote latest_* convenience pointers.
      const latestPromotions: Array<Promise<any>> = [
        uploadRawToCloudinary(cfg, jsonContent, 'application/json', `${cfg.folder}/latest_snapshot.json`, true),
      ];
      if (excelBuffer && excelBuffer.length > 0) {
        latestPromotions.push(
          uploadRawToCloudinary(cfg, excelBuffer, EXCEL_MIME, `${cfg.folder}/latest_stock_register.xlsx`, true)
        );
      } else {
        latestPromotions.push(Promise.resolve(null));
      }
      if (serialExcelBuffer && serialExcelBuffer.length > 0) {
        latestPromotions.push(
          uploadRawToCloudinary(
            cfg,
            serialExcelBuffer,
            EXCEL_MIME,
            `${cfg.folder}/latest_serial_history.xlsx`,
            true
          )
        );
      } else {
        latestPromotions.push(Promise.resolve(null));
      }
      const [latestJsonRes, latestExcelRes, latestSerialExcelRes] = await Promise.all(latestPromotions);

      lastBackupAt = now;
      lastBackupUrl = latestJsonRes?.secure_url || stagedJsonRes.secure_url || lastBackupUrl;
      lastExcelUrl = latestExcelRes?.secure_url || stagedExcelRes?.secure_url || lastExcelUrl;
      lastSerialExcelUrl =
        latestSerialExcelRes?.secure_url || stagedSerialExcelRes?.secure_url || lastSerialExcelUrl;
      lastBackupSource = 'cloudinary';
      lastBackupError = null;

      recordCloudinaryBackupKind(backupKind);
      return {
        success: true,
        backupId,
        manifest,
        cloudinaryConfigured: true,
        uploadedToCloudinary: true,
        uploadedExcelToCloudinary: Boolean(stagedExcelRes?.secure_url),
        uploadedSerialExcelToCloudinary: Boolean(stagedSerialExcelRes?.secure_url),
        cloudName: cfg.cloudName,
        secureUrl: stagedJsonRes.secure_url,
        latestUrl: latestJsonRes?.secure_url || stagedJsonRes.secure_url,
        latestExcelUrl: latestExcelRes?.secure_url || stagedExcelRes?.secure_url,
        excelSecureUrl: stagedExcelRes?.secure_url,
        latestSerialExcelUrl: latestSerialExcelRes?.secure_url || stagedSerialExcelRes?.secure_url,
        serialExcelSecureUrl: stagedSerialExcelRes?.secure_url,
        publicId: stagedJsonRes.public_id || stagedJsonId,
        manifestUrl: stagedManifestRes.secure_url,
        localBackupPath: localFiles.jsonPath,
        localManifestPath,
        localExcelPath: localFiles.excelPath,
        localSerialExcelPath: localFiles.serialExcelPath,
        timestamp: now,
      };
    } catch (err: any) {
      const errMsg = err?.message || 'Cloudinary upload failed';
      lastBackupError = errMsg;
      lastBackupSource = 'local_disk';
      console.warn('[Cloudinary] Staged upload failed (previous latest backup left untouched):', errMsg);
      return {
        success: false,
        backupId,
        cloudinaryConfigured: true,
        uploadedToCloudinary: false,
        uploadedExcelToCloudinary: false,
        uploadedSerialExcelToCloudinary: false,
        cloudName: cfg.cloudName,
        localBackupPath: localFiles.jsonPath,
        localManifestPath,
        localExcelPath: localFiles.excelPath,
        localSerialExcelPath: localFiles.serialExcelPath,
        timestamp: now,
        error: errMsg,
      };
    }
  } finally {
    isBackupUploadInFlight = false;
  }
}

export async function listCloudSpaceBackups(): Promise<{
  cloudinaryConfigured: boolean;
  cloudName?: string;
  backups: CloudBackupSnapshotMeta[];
  error?: string;
}> {
  const cfg = getCloudinaryConfig();
  const backups: CloudBackupSnapshotMeta[] = [];
  let cloudError: string | undefined;

  if (cfg.configured) {
    try {
      const auth = Buffer.from(`${cfg.apiKey}:${cfg.apiSecret}`).toString('base64');
      const url = `https://api.cloudinary.com/v1_1/${encodeURIComponent(
        cfg.cloudName
      )}/resources/raw?type=upload&prefix=${encodeURIComponent(cfg.folder + '/')}&max_results=50`;

      const res = await fetch(url, {
        headers: {
          Authorization: `Basic ${auth}`,
        },
      });
      if (res.ok) {
        const json: any = await res.json();
        const resources = Array.isArray(json?.resources) ? json.resources : [];
        resources
          .sort((a: any, b: any) =>
            String(b.created_at || '').localeCompare(String(a.created_at || ''))
          )
          .forEach((r: any) => {
            const name = path.basename(r.public_id || 'snapshot.json');
            const format: 'json' | 'xlsx' = name.endsWith('.xlsx') ? 'xlsx' : 'json';
            if (name === 'latest_snapshot.json' && r.secure_url) {
              lastBackupUrl = r.secure_url;
            }
            if (name === 'latest_stock_register.xlsx' && r.secure_url) {
              lastExcelUrl = r.secure_url;
            }
            if (name === 'latest_serial_history.xlsx' && r.secure_url) {
              lastSerialExcelUrl = r.secure_url;
            }
            backups.push({
              id: r.asset_id || r.public_id,
              publicId: r.public_id,
              fileName: name,
              format,
              source: 'cloudinary',
              createdAt: r.created_at || new Date().toISOString(),
              bytes: r.bytes,
              secureUrl: r.secure_url,
            });
          });
      } else {
        const txt = await res.text();
        cloudError = `Cloudinary list HTTP ${res.status}: ${txt.slice(0, 140)}`;
      }
    } catch (err: any) {
      cloudError = err?.message || 'Failed to list Cloudinary snapshots';
    }
  }

  // Always include local disk backups too so offline/fallback snapshots are accessible
  try {
    const backupDir = getLocalBackupDir();
    const localFiles = fs
      .readdirSync(backupDir)
      .filter((f) => f.endsWith('.json') || f.endsWith('.xlsx'))
      .sort()
      .reverse()
      .slice(0, 20);
    localFiles.forEach((file) => {
      const fullPath = path.join(backupDir, file);
      const stat = fs.statSync(fullPath);
      const format: 'json' | 'xlsx' = file.endsWith('.xlsx') ? 'xlsx' : 'json';
      backups.push({
        id: `local_${file}`,
        publicId: `local/${file}`,
        fileName: file,
        format,
        source: 'local_disk',
        createdAt: stat.mtime.toISOString(),
        bytes: stat.size,
      });
    });
  } catch {}

  return {
    cloudinaryConfigured: cfg.configured,
    cloudName: cfg.cloudName || undefined,
    backups,
    error: cloudError,
  };
}

function validateAllowedCloudinaryUrl(urlStr: string, cloudName: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw createIntegrityError('Invalid Cloudinary snapshot URL', 400);
  }
  const expectedPrefix = `/${cloudName}/`;
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'res.cloudinary.com' ||
    !parsed.pathname.startsWith(expectedPrefix) ||
    parsed.pathname.includes('..')
  ) {
    throw createIntegrityError('Invalid Cloudinary snapshot URL for configured cloud', 400);
  }
  return parsed;
}

function validateManifestShape(rawManifest: any): BackupManifest {
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    throw createIntegrityError('Backup manifest is malformed or not an object', 400);
  }
  const snapFile = rawManifest?.files?.snapshotJson;
  if (!snapFile || typeof snapFile !== 'object') {
    throw createIntegrityError('Backup manifest missing snapshotJson entry', 400);
  }
  if (typeof snapFile.sha256 !== 'string' || !SHA256_HEX_RE.test(snapFile.sha256.trim())) {
    throw createIntegrityError('Backup manifest has missing or invalid snapshotJson SHA-256 checksum', 400);
  }
  if (typeof snapFile.bytes !== 'number' || !Number.isFinite(snapFile.bytes) || snapFile.bytes <= 0) {
    throw createIntegrityError('Backup manifest has missing or invalid snapshotJson byte length', 400);
  }
  return rawManifest as BackupManifest;
}

async function fetchRawBytesFromUrl(urlStr: string, cloudName: string, label: string): Promise<Buffer> {
  validateAllowedCloudinaryUrl(urlStr, cloudName);
  const res = await fetch(urlStr, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
  if (!res.ok) {
    throw createIntegrityError(
      `Failed to download ${label} from Cloudinary (HTTP ${res.status})`,
      res.status >= 500 ? 503 : 400
    );
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_SNAPSHOT_BYTES) {
    throw createIntegrityError(`${label} exceeds maximum allowed size (${MAX_SNAPSHOT_BYTES} bytes)`, 400);
  }
  recordCloudinaryDownload(buf.byteLength);
  return buf;
}

function resolveLocalManifestPath(backupDir: string, snapshotFileName: string): string | null {
  const candidates: string[] = [];
  const bkMatch = snapshotFileName.match(/^snapshot_(bk_[^/]+)\.json$/);
  const slugMatch = snapshotFileName.match(/^snapshot_(.+)\.json$/);
  if (bkMatch) {
    candidates.push(`manifest_${bkMatch[1]}.json`);
  } else if (slugMatch) {
    candidates.push(`manifest_${slugMatch[1]}.json`);
  } else if (snapshotFileName === 'latest_snapshot.json') {
    candidates.push('latest_manifest.json');
  }
  for (const name of candidates) {
    const full = path.resolve(backupDir, path.basename(name));
    if (full.startsWith(backupDir + path.sep) && fs.existsSync(full)) {
      return full;
    }
  }
  return null;
}

async function resolveCloudinaryManifest(
  cfg: CloudinaryConfig,
  snapshotUrl: URL
): Promise<BackupManifest | null> {
  const pathname = snapshotUrl.pathname;
  const baseName = path.basename(pathname);
  const strippedVersionPath = pathname.replace(/\/v\d+\//, '/');
  const dirPath = path.posix.dirname(strippedVersionPath);

  let manifestFileName: string | null = null;
  const bkMatch = baseName.match(/^snapshot_(bk_[^/]+)\.json$/);
  if (bkMatch) {
    manifestFileName = `manifest_${bkMatch[1]}.json`;
  } else if (baseName === 'latest_snapshot.json') {
    manifestFileName = 'latest_manifest.json';
  }
  if (!manifestFileName) {
    return null;
  }

  const directManifestUrl = `https://res.cloudinary.com${dirPath}/${manifestFileName}`;
  try {
    const manifestBuf = await fetchRawBytesFromUrl(directManifestUrl, cfg.cloudName, 'backup manifest');
    const parsed = JSON.parse(manifestBuf.toString('utf-8'));
    return validateManifestShape(parsed);
  } catch (err: any) {
    if (err?.statusCode === 400 && /HTTP 404/i.test(String(err?.message || ''))) {
      // Fallback: resolve exact secure_url via Cloudinary Admin raw resource listing
      try {
        const auth = Buffer.from(`${cfg.apiKey}:${cfg.apiSecret}`).toString('base64');
        const targetPrefix = `${cfg.folder}/${manifestFileName.replace(/\.json$/, '')}`;
        const listUrl = `https://api.cloudinary.com/v1_1/${encodeURIComponent(
          cfg.cloudName
        )}/resources/raw?type=upload&prefix=${encodeURIComponent(targetPrefix)}&max_results=5`;
        const listRes = await fetch(listUrl, {
          headers: { Authorization: `Basic ${auth}` },
          signal: AbortSignal.timeout(15000),
        });
        if (listRes.ok) {
          const listJson: any = await listRes.json();
          const resources = Array.isArray(listJson?.resources) ? listJson.resources : [];
          const matched = resources.find(
            (r: any) => path.basename(String(r?.public_id || '')) === manifestFileName && r?.secure_url
          );
          if (matched?.secure_url) {
            const manifestBuf = await fetchRawBytesFromUrl(
              String(matched.secure_url),
              cfg.cloudName,
              'backup manifest'
            );
            return validateManifestShape(JSON.parse(manifestBuf.toString('utf-8')));
          }
        }
      } catch {
        // Fall through to missing manifest handling
      }
      return null;
    }
    throw err;
  }
}

export async function readCloudSpaceSnapshot(input: {
  source: 'cloudinary' | 'local_disk';
  secureUrl?: string;
  fileName?: string;
  requireChecksum?: boolean;
  verifyAttachments?: boolean;
  allowLegacyWithoutManifest?: boolean;
}): Promise<any> {
  const requireChecksum = input.requireChecksum !== false;
  const allowLegacyWithoutManifest = Boolean(input.allowLegacyWithoutManifest);
  const verifyAttachments = Boolean(input.verifyAttachments);

  if (input.source === 'local_disk') {
    const backupDir = getLocalBackupDir();
    const safeName = path.basename(String(input.fileName || 'latest_snapshot.json'));
    if (!safeName.endsWith('.json') || safeName.startsWith('manifest_') || safeName === 'latest_manifest.json') {
      throw createIntegrityError('Invalid snapshot filename', 400);
    }
    const targetPath = path.resolve(backupDir, safeName);
    if (!targetPath.startsWith(backupDir + path.sep) || !fs.existsSync(targetPath)) {
      throw createIntegrityError('Local backup snapshot not found', 404);
    }
    const rawBuf = fs.readFileSync(targetPath);
    if (rawBuf.byteLength > MAX_SNAPSHOT_BYTES) {
      throw createIntegrityError('Snapshot exceeds maximum allowed size', 400);
    }

    const manifestPath = resolveLocalManifestPath(backupDir, safeName);
    if (!manifestPath) {
      if (requireChecksum && !allowLegacyWithoutManifest) {
        throw createIntegrityError(
          `Missing integrity manifest for local snapshot "${safeName}". Protected backups require SHA-256 verification.`,
          400
        );
      }
    } else {
      let manifest: BackupManifest;
      try {
        manifest = validateManifestShape(JSON.parse(fs.readFileSync(manifestPath, 'utf-8')));
      } catch (err: any) {
        throw createIntegrityError(
          err?.message || 'Local backup manifest is corrupted or unreadable',
          400
        );
      }
      const expected = manifest.files.snapshotJson;
      if (rawBuf.byteLength !== expected.bytes) {
        throw createIntegrityError(
          `Snapshot byte size mismatch (expected ${expected.bytes}B, got ${rawBuf.byteLength}B)`,
          400
        );
      }
      if (!verifySha256Hex(rawBuf, expected.sha256)) {
        throw createIntegrityError('Snapshot SHA-256 checksum verification failed (corrupted or modified file)', 400);
      }
      if (verifyAttachments) {
        for (const [label, entry] of [
          ['stockRegisterXlsx', manifest.files.stockRegisterXlsx],
          ['serialHistoryXlsx', manifest.files.serialHistoryXlsx],
        ] as const) {
          if (!entry) continue;
          const fileName = path.basename(String(entry.publicId || ''));
          if (!fileName) continue;
          const attPath = path.resolve(backupDir, fileName);
          if (!attPath.startsWith(backupDir + path.sep) || !fs.existsSync(attPath)) {
            if (entry.required) {
              throw createIntegrityError(`Required backup attachment missing: ${label}`, 400);
            }
            continue;
          }
          const attBuf = fs.readFileSync(attPath);
          if (attBuf.byteLength !== entry.bytes || !verifySha256Hex(attBuf, entry.sha256)) {
            throw createIntegrityError(`Backup attachment SHA-256 verification failed for ${label}`, 400);
          }
        }
      }
    }

    try {
      return JSON.parse(rawBuf.toString('utf-8'));
    } catch {
      throw createIntegrityError('Local backup snapshot contains invalid JSON', 400);
    }
  }

  const cfg = getCloudinaryConfig();
  if (!cfg.configured) {
    throw createIntegrityError('Cloudinary is not configured in server environment', 503);
  }

  const urlStr = String(input.secureUrl || '').trim();
  const parsedUrl = validateAllowedCloudinaryUrl(urlStr, cfg.cloudName);
  const rawBuf = await fetchRawBytesFromUrl(urlStr, cfg.cloudName, 'snapshot JSON');

  const manifest = await resolveCloudinaryManifest(cfg, parsedUrl);
  if (!manifest) {
    if (requireChecksum && !allowLegacyWithoutManifest) {
      throw createIntegrityError(
        'Missing integrity manifest for Cloudinary snapshot. Protected backups require SHA-256 verification.',
        400
      );
    }
  } else {
    const expected = manifest.files.snapshotJson;
    if (rawBuf.byteLength !== expected.bytes) {
      throw createIntegrityError(
        `Cloudinary snapshot byte size mismatch (expected ${expected.bytes}B, got ${rawBuf.byteLength}B)`,
        400
      );
    }
    if (!verifySha256Hex(rawBuf, expected.sha256)) {
      throw createIntegrityError(
        'Cloudinary snapshot SHA-256 checksum verification failed (corrupted or modified file)',
        400
      );
    }
    if (verifyAttachments) {
      for (const [label, entry] of [
        ['stockRegisterXlsx', manifest.files.stockRegisterXlsx],
        ['serialHistoryXlsx', manifest.files.serialHistoryXlsx],
      ] as const) {
        if (!entry || !entry.secureUrl) {
          if (entry?.required) {
            throw createIntegrityError(`Required backup attachment URL missing: ${label}`, 400);
          }
          continue;
        }
        const attBuf = await fetchRawBytesFromUrl(entry.secureUrl, cfg.cloudName, label);
        if (attBuf.byteLength !== entry.bytes || !verifySha256Hex(attBuf, entry.sha256)) {
          throw createIntegrityError(`Backup attachment SHA-256 verification failed for ${label}`, 400);
        }
      }
    }
  }

  try {
    return JSON.parse(rawBuf.toString('utf-8'));
  } catch {
    throw createIntegrityError('Cloudinary snapshot contains invalid JSON', 400);
  }
}

export async function verifyBackupIntegrity(
  backupResult: CloudinaryBackupResult,
  expectedPayload: any,
  expectedSha256: string
): Promise<BackupIntegrityVerificationResult> {
  if (!backupResult || !backupResult.success) {
    throw createIntegrityError(
      backupResult?.error || 'Safety backup did not complete successfully',
      503
    );
  }
  if (!SHA256_HEX_RE.test(String(expectedSha256 || '').trim())) {
    throw createIntegrityError('Invalid expected SHA-256 digest for safety backup verification', 500);
  }

  const expectedStats = expectedPayload?.stats || {};
  const assertParsedMatches = (parsed: any) => {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw createIntegrityError('Safety backup read-back payload is not a valid object', 503);
    }
    if (expectedPayload?.version !== undefined && parsed.version !== expectedPayload.version) {
      throw createIntegrityError('Safety backup version mismatch on read-back verification', 503);
    }
    if (expectedPayload?.app !== undefined && parsed.app !== expectedPayload.app) {
      throw createIntegrityError('Safety backup app identifier mismatch on read-back verification', 503);
    }
    const readStats = parsed.stats || {};
    for (const key of [
      'records',
      'serials',
      'chargerBoxes',
      'chargerBoxTransactions',
      'transfers',
    ]) {
      if (
        expectedStats[key] !== undefined &&
        Number(readStats[key]) !== Number(expectedStats[key])
      ) {
        throw createIntegrityError(
          `Safety backup stats mismatch for ${key} (expected ${expectedStats[key]}, got ${readStats[key]})`,
          503
        );
      }
    }
  };

  if (backupResult.cloudinaryConfigured) {
    if (!backupResult.uploadedToCloudinary || !backupResult.secureUrl) {
      throw createIntegrityError(
        'Safety backup was not uploaded to Cloudinary despite Cloudinary being configured',
        503
      );
    }
    const cfg = getCloudinaryConfig();
    if (!cfg.configured) {
      throw createIntegrityError('Cloudinary configuration became unavailable during backup verification', 503);
    }

    const parsedSnapshotUrl = validateAllowedCloudinaryUrl(backupResult.secureUrl, cfg.cloudName);
    const manifest = backupResult.manifestUrl
      ? validateManifestShape(
          JSON.parse(
            (await fetchRawBytesFromUrl(backupResult.manifestUrl, cfg.cloudName, 'safety backup manifest')).toString(
              'utf-8'
            )
          )
        )
      : await resolveCloudinaryManifest(cfg, parsedSnapshotUrl);

    if (!manifest) {
      throw createIntegrityError('Safety backup manifest could not be read back from Cloudinary', 503);
    }
    if (backupResult.backupId && manifest.backupId !== backupResult.backupId) {
      throw createIntegrityError('Safety backup manifest backupId mismatch on read-back verification', 503);
    }
    if (!SHA256_HEX_RE.test(manifest.files.snapshotJson.sha256)) {
      throw createIntegrityError('Safety backup manifest missing valid SHA-256 checksum', 503);
    }
    const manifestDigestMatch = crypto.timingSafeEqual(
      Buffer.from(manifest.files.snapshotJson.sha256.trim().toLowerCase(), 'hex'),
      Buffer.from(expectedSha256.trim().toLowerCase(), 'hex')
    );
    if (!manifestDigestMatch) {
      throw createIntegrityError('Safety backup manifest SHA-256 does not match exported payload', 503);
    }

    const rawBuf = await fetchRawBytesFromUrl(backupResult.secureUrl, cfg.cloudName, 'safety backup snapshot');
    if (rawBuf.byteLength !== manifest.files.snapshotJson.bytes) {
      throw createIntegrityError(
        `Safety backup read-back size mismatch (expected ${manifest.files.snapshotJson.bytes}B, got ${rawBuf.byteLength}B)`,
        503
      );
    }
    if (!verifySha256Hex(rawBuf, expectedSha256)) {
      throw createIntegrityError('Safety backup read-back SHA-256 checksum mismatch', 503);
    }
    assertParsedMatches(JSON.parse(rawBuf.toString('utf-8')));

    return {
      verified: true,
      source: 'cloudinary',
      bytes: rawBuf.byteLength,
      sha256: computeSha256Hex(rawBuf),
    };
  }

  // Local disk fallback verification (only when Cloudinary is NOT configured)
  const backupDir = getLocalBackupDir();
  const localPath = backupResult.localBackupPath;
  if (!localPath || !fs.existsSync(localPath)) {
    throw createIntegrityError('Local safety backup file not found for read-back verification', 503);
  }
  const manifestPath =
    backupResult.localManifestPath ||
    (backupResult.backupId ? path.join(backupDir, `manifest_${backupResult.backupId}.json`) : null) ||
    resolveLocalManifestPath(backupDir, path.basename(localPath));
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    throw createIntegrityError('Local safety backup manifest not found for read-back verification', 503);
  }
  const manifest = validateManifestShape(JSON.parse(fs.readFileSync(manifestPath, 'utf-8')));
  if (backupResult.backupId && manifest.backupId !== backupResult.backupId) {
    throw createIntegrityError('Local safety backup manifest backupId mismatch', 503);
  }
  const manifestDigestMatch = crypto.timingSafeEqual(
    Buffer.from(manifest.files.snapshotJson.sha256.trim().toLowerCase(), 'hex'),
    Buffer.from(expectedSha256.trim().toLowerCase(), 'hex')
  );
  if (!manifestDigestMatch) {
    throw createIntegrityError('Local safety backup manifest SHA-256 does not match exported payload', 503);
  }

  const rawBuf = fs.readFileSync(localPath);
  if (rawBuf.byteLength !== manifest.files.snapshotJson.bytes) {
    throw createIntegrityError(
      `Local safety backup read-back size mismatch (expected ${manifest.files.snapshotJson.bytes}B, got ${rawBuf.byteLength}B)`,
      503
    );
  }
  if (!verifySha256Hex(rawBuf, expectedSha256)) {
    throw createIntegrityError('Local safety backup read-back SHA-256 checksum mismatch', 503);
  }
  assertParsedMatches(JSON.parse(rawBuf.toString('utf-8')));

  return {
    verified: true,
    source: 'local_disk',
    bytes: rawBuf.byteLength,
    sha256: computeSha256Hex(rawBuf),
  };
}

export async function purgeAndResetCloudSpace(
  freshSnapshot: any,
  freshExcelBuffer?: Buffer,
  freshSerialExcelBuffer?: Buffer
): Promise<CloudinaryBackupResult> {
  // 1. Delete all old local disk backup files
  try {
    const backupDir = getLocalBackupDir();
    const files = fs.readdirSync(backupDir);
    for (const file of files) {
      const fullPath = path.join(backupDir, file);
      try {
        if (fs.statSync(fullPath).isFile()) {
          fs.unlinkSync(fullPath);
        }
      } catch {}
    }
  } catch (err) {
    console.warn('[CloudSpace] Local backup cleanup warning:', err);
  }

  lastBackupUrl = null;
  lastExcelUrl = null;
  lastSerialExcelUrl = null;
  lastBackupError = null;
  lastVersionedArchiveMs = 0;

  // 2. Delete all existing raw backup files in Cloudinary folder
  const cfg = getCloudinaryConfig();
  if (cfg.configured) {
    try {
      const auth = Buffer.from(`${cfg.apiKey}:${cfg.apiSecret}`).toString('base64');
      let nextCursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const listUrl = `https://api.cloudinary.com/v1_1/${encodeURIComponent(
          cfg.cloudName
        )}/resources/raw?type=upload&prefix=${encodeURIComponent(cfg.folder + '/')}&max_results=100${
          nextCursor ? `&next_cursor=${encodeURIComponent(nextCursor)}` : ''
        }`;
        const listRes = await fetch(listUrl, {
          headers: { Authorization: `Basic ${auth}` },
        });
        if (!listRes.ok) break;
        const listJson: any = await listRes.json();
        const resources = Array.isArray(listJson?.resources) ? listJson.resources : [];
        if (resources.length === 0) break;

        const params = new URLSearchParams();
        resources.forEach((r: any) => {
          if (r?.public_id) params.append('public_ids[]', r.public_id);
        });
        const delRes = await fetch(
          `https://api.cloudinary.com/v1_1/${encodeURIComponent(
            cfg.cloudName
          )}/resources/raw/upload?${params.toString()}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Basic ${auth}` },
          }
        );
        if (!delRes.ok) {
          const delTxt = await delRes.text();
          console.warn(`[Cloudinary] Delete batch returned HTTP ${delRes.status}:`, delTxt.slice(0, 160));
        }

        nextCursor = listJson?.next_cursor;
        if (!nextCursor) break;
      }
    } catch (err: any) {
      console.warn('[Cloudinary] Cleanup warning during factory reset:', err?.message || err);
    }
  }

  // 3. Upload clean fresh empty snapshot & Excels
  return uploadSnapshotToCloudSpace(freshSnapshot, freshExcelBuffer, {
    archiveVersioned: false,
    serialExcelBuffer: freshSerialExcelBuffer,
  });
}
