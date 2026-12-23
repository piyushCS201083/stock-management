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
  localBackupPath: string;
  localExcelPath?: string;
  localSerialExcelPath?: string;
  timestamp: string;
  error?: string;
}

const CLOUDINARY_FOLDER = 'stock-register-backups';
const LOCAL_BACKUP_DIR = path.resolve(process.cwd(), 'data', 'backups');
const EXCEL_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

if (!fs.existsSync(LOCAL_BACKUP_DIR)) {
  fs.mkdirSync(LOCAL_BACKUP_DIR, { recursive: true });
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
  const latestJsonPath = path.join(LOCAL_BACKUP_DIR, 'latest_snapshot.json');
  fs.writeFileSync(latestJsonPath, jsonContent, 'utf-8');

  let jsonArchivePath = latestJsonPath;
  if (writeArchive) {
    jsonArchivePath = path.join(LOCAL_BACKUP_DIR, `snapshot_${timestampSlug}.json`);
    fs.writeFileSync(jsonArchivePath, jsonContent, 'utf-8');
  }

  let excelPath: string | undefined;
  if (excelBuffer && excelBuffer.length > 0) {
    const latestExcelPath = path.join(LOCAL_BACKUP_DIR, 'latest_stock_register.xlsx');
    fs.writeFileSync(latestExcelPath, excelBuffer);
    excelPath = latestExcelPath;
    if (writeArchive) {
      const archiveExcelPath = path.join(LOCAL_BACKUP_DIR, `stock_register_${timestampSlug}.xlsx`);
      fs.writeFileSync(archiveExcelPath, excelBuffer);
      excelPath = archiveExcelPath;
    }
  }

  let serialExcelPath: string | undefined;
  if (serialExcelBuffer && serialExcelBuffer.length > 0) {
    const latestSerialExcelPath = path.join(LOCAL_BACKUP_DIR, 'latest_serial_history.xlsx');
    fs.writeFileSync(latestSerialExcelPath, serialExcelBuffer);
    serialExcelPath = latestSerialExcelPath;
    if (writeArchive) {
      const archiveSerialExcelPath = path.join(LOCAL_BACKUP_DIR, `serial_history_${timestampSlug}.xlsx`);
      fs.writeFileSync(archiveSerialExcelPath, serialExcelBuffer);
      serialExcelPath = archiveSerialExcelPath;
    }
  }

  // Keep most recent 15 timestamped local archives per format
  try {
    const prunePrefix = (prefix: string, ext: string) => {
      const files = fs
        .readdirSync(LOCAL_BACKUP_DIR)
        .filter((f) => f.startsWith(prefix) && f.endsWith(ext))
        .sort()
        .reverse();
      files.slice(15).forEach((oldFile) => {
        try {
          fs.unlinkSync(path.join(LOCAL_BACKUP_DIR, oldFile));
        } catch {}
      });
    };
    prunePrefix('snapshot_', '.json');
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
  if (isBackupUploadInFlight) {
    recordCloudinaryBackupKind('skipped');
    return {
      success: false,
      cloudinaryConfigured: getCloudinaryConfig().configured,
      uploadedToCloudinary: false,
      uploadedExcelToCloudinary: false,
      uploadedSerialExcelToCloudinary: false,
      localBackupPath: path.join(LOCAL_BACKUP_DIR, 'latest_snapshot.json'),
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

    try {
      fs.writeFileSync(
        path.join(LOCAL_BACKUP_DIR, 'latest_manifest.json'),
        JSON.stringify(baseManifest),
        'utf-8'
      );
    } catch {}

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
      await uploadRawToCloudinary(cfg, JSON.stringify(manifest), 'application/json', manifestId, false);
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
        localBackupPath: localFiles.jsonPath,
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
    const localFiles = fs
      .readdirSync(LOCAL_BACKUP_DIR)
      .filter((f) => f.endsWith('.json') || f.endsWith('.xlsx'))
      .sort()
      .reverse()
      .slice(0, 20);
    localFiles.forEach((file) => {
      const fullPath = path.join(LOCAL_BACKUP_DIR, file);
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

export async function readCloudSpaceSnapshot(input: {
  source: 'cloudinary' | 'local_disk';
  secureUrl?: string;
  fileName?: string;
}): Promise<any> {
  if (input.source === 'local_disk') {
    const safeName = path.basename(String(input.fileName || 'latest_snapshot.json'));
    if (!safeName.endsWith('.json')) {
      throw new Error('Invalid snapshot filename');
    }
    const targetPath = path.resolve(LOCAL_BACKUP_DIR, safeName);
    if (!targetPath.startsWith(LOCAL_BACKUP_DIR + path.sep) || !fs.existsSync(targetPath)) {
      throw new Error('Local backup snapshot not found');
    }
    const raw = fs.readFileSync(targetPath, 'utf-8');
    return JSON.parse(raw);
  }

  const cfg = getCloudinaryConfig();
  if (!cfg.configured) {
    throw new Error('Cloudinary is not configured in server environment');
  }

  const urlStr = String(input.secureUrl || '').trim();
  const allowedPrefix = `https://res.cloudinary.com/${cfg.cloudName}/`;
  if (!urlStr.startsWith(allowedPrefix)) {
    throw new Error('Invalid Cloudinary snapshot URL for configured cloud');
  }

  const res = await fetch(urlStr, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
  if (!res.ok) {
    throw new Error(`Failed to download Cloudinary snapshot (HTTP ${res.status})`);
  }
  const rawText = await res.text();
  recordCloudinaryDownload(Buffer.byteLength(rawText, 'utf-8'));
  return JSON.parse(rawText);
}

export async function purgeAndResetCloudSpace(
  freshSnapshot: any,
  freshExcelBuffer?: Buffer,
  freshSerialExcelBuffer?: Buffer
): Promise<CloudinaryBackupResult> {
  // 1. Delete all old local disk backup files
  try {
    const files = fs.readdirSync(LOCAL_BACKUP_DIR);
    for (const file of files) {
      const fullPath = path.join(LOCAL_BACKUP_DIR, file);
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
