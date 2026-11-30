import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/**
 * Authoritative list of source code files tracked for worker version hashing & OTA self-update.
 * Keep in sync with computeLocalWorkerVersion() in worker/worker.ts.
 */
export const WORKER_VERSION_FILES = [
  'worker.ts',
  'ai_video_automation.ts',
  'automation.ts',
  'src/lib/flowVideoDownload.ts',
  'src/lib/flowPoolErrorClassifier.ts',
  'video_automation.ts',
  'watermarkRemover.ts',
  'xhs_automation.ts',
] as const;

const WORKER_PACKAGE_JSON = JSON.stringify(
  {
    name: 'ai-studio-worker-light',
    version: '1.0.0',
    scripts: {
      start: 'tsx worker.ts',
    },
    dependencies: {
      'socket.io-client': '^4.7.5',
      'chrome-remote-interface': '^0.34.0',
      tsx: '^4.21.0',
      sharp: '^0.33.3',
      puppeteer: '^24.40.0',
      'opencv-wasm': '4.3.0-10',
      '@nut-tree-fork/nut-js': '^4.2.6',
      open: '^10.1.0',
      'fluent-ffmpeg': '^2.1.2',
      '@ffmpeg-installer/ffmpeg': '^1.1.0',
      execa: '^8.0.1',
    },
  },
  null,
  2
);

const MOCK_DB_CODE = `
const dbStore = new Map();
const dbMock = {
    store: dbStore,
    prepare: (sql) => ({
        run: (...args) => ({ changes: 1, lastInsertRowid: 1 }),
        get: (...args) => {
            if (sql.includes('system_config') || (args[0] && typeof args[0] === 'string' && args[0].includes('config'))) {
                return { value: JSON.stringify({
                    chromePath: 'C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe',
                    userDataDir: 'C:\\\\ChromeDebug',
                    pasteMin: 5, pasteMax: 10, clickMin: 8, clickMax: 15, downloadMin: 120, downloadMax: 240
                })};
            }
            return dbStore.get(args[0]) || null;
        },
        all: (...args) => []
    }),
    exec: (sql) => {}
};
export default dbMock;
`;

function writeFileIfChanged(targetPath: string, content: string | Buffer): boolean {
  const nextBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf-8');
  if (fs.existsSync(targetPath)) {
    try {
      const existing = fs.readFileSync(targetPath);
      if (existing.equals(nextBuf)) return false;
    } catch {}
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, nextBuf);
  return true;
}

/**
 * Compute deterministic 16-char hex version hash from worker files in a directory.
 * Normalizes CRLF -> LF so Linux servers and Windows VM nodes always compute the exact same hash.
 */
export function computeWorkerVersionFromDir(dir: string): string {
  const hash = crypto.createHash('sha256');
  let found = 0;
  for (const rel of WORKER_VERSION_FILES) {
    const full = path.join(dir, ...rel.split('/'));
    if (fs.existsSync(full)) {
      const normalized = fs.readFileSync(full, 'utf-8').replace(/\r\n/g, '\n');
      hash.update(rel);
      hash.update('\0');
      hash.update(normalized);
      hash.update('\0');
      found++;
    }
  }
  if (!found) return 'missing';
  return hash.digest('hex').slice(0, 16);
}

/**
 * Synchronize server source files into worker_dist/ automatically whenever any source file changes.
 * Safe and fast to call on server startup, /api/worker/version, /api/worker/download, and OTA checks.
 */
export function syncWorkerDist(rootDir: string): { changed: boolean; version: string } {
  const distDir = path.join(rootDir, 'worker_dist');
  fs.mkdirSync(path.join(distDir, 'src', 'db'), { recursive: true });
  fs.mkdirSync(path.join(distDir, 'src', 'lib'), { recursive: true });

  let changed = false;

  const directCopies: Array<{ src: string; dst: string; optional?: boolean }> = [
    { src: 'automation.ts', dst: 'automation.ts' },
    { src: 'ai_video_automation.ts', dst: 'ai_video_automation.ts' },
    { src: 'src/lib/flowVideoDownload.ts', dst: 'src/lib/flowVideoDownload.ts' },
    { src: 'src/lib/flowPoolErrorClassifier.ts', dst: 'src/lib/flowPoolErrorClassifier.ts' },
    { src: 'video_automation.ts', dst: 'video_automation.ts', optional: true },
    { src: 'watermarkRemover.ts', dst: 'watermarkRemover.ts', optional: true },
    { src: 'xhs_automation.ts', dst: 'xhs_automation.ts', optional: true },
  ];

  for (const entry of directCopies) {
    const srcPath = path.join(rootDir, ...entry.src.split('/'));
    if (!fs.existsSync(srcPath)) {
      if (entry.optional) continue;
      continue;
    }
    const dstPath = path.join(distDir, ...entry.dst.split('/'));
    const srcBuf = fs.readFileSync(srcPath);
    if (writeFileIfChanged(dstPath, srcBuf)) {
      changed = true;
    }
  }

  const workerSrcPath = path.join(rootDir, 'worker', 'worker.ts');
  if (fs.existsSync(workerSrcPath)) {
    const workerCode = fs.readFileSync(workerSrcPath, 'utf-8').replace(/from "\.\.\//g, 'from "./');
    if (writeFileIfChanged(path.join(distDir, 'worker.ts'), workerCode)) {
      changed = true;
    }
  }

  // Ensure mock db and package.json exist in worker_dist
  if (!fs.existsSync(path.join(distDir, 'src', 'db', 'db.js'))) {
    writeFileIfChanged(path.join(distDir, 'src', 'db', 'db.js'), MOCK_DB_CODE);
  }
  if (!fs.existsSync(path.join(distDir, 'src', 'db', 'db.ts'))) {
    writeFileIfChanged(path.join(distDir, 'src', 'db', 'db.ts'), MOCK_DB_CODE);
  }
  if (writeFileIfChanged(path.join(distDir, 'package.json'), WORKER_PACKAGE_JSON)) {
    changed = true;
  }

  const version = computeWorkerVersionFromDir(distDir);
  return { changed, version };
}

export interface WorkerOtaFileEntry {
  path: string;
  contentBase64: string;
  sha256: string;
}

export interface WorkerOtaBundle {
  version: string;
  generatedAt: string;
  files: WorkerOtaFileEntry[];
}

export function buildWorkerOtaBundle(rootDir: string): WorkerOtaBundle {
  const { version } = syncWorkerDist(rootDir);
  const distDir = path.join(rootDir, 'worker_dist');
  const candidatePaths = [...WORKER_VERSION_FILES, 'package.json'];
  const files: WorkerOtaFileEntry[] = [];

  for (const rel of candidatePaths) {
    const full = path.join(distDir, ...rel.split('/'));
    if (!fs.existsSync(full)) continue;
    const buf = fs.readFileSync(full);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    files.push({
      path: rel,
      contentBase64: buf.toString('base64'),
      sha256,
    });
  }

  return {
    version,
    generatedAt: new Date().toISOString(),
    files,
  };
}
