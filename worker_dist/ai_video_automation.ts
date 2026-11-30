process.env.TZ = 'Asia/Shanghai';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import CDP from 'chrome-remote-interface';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import db from './src/db/db.js';
import { downloadDir, ensureBrowserLaunched, FLOW_CHROME_PORT, getAutomationConfig, jobProgress, restartControlledFlowBrowser } from './automation.js';
import {
  getFlowDownloadResolution,
  getFlowImageAspectRatio,
  getFlowImageDownloadResolution,
  getFlowImageThinkingLevel,
  isFlowImageFilename,
  matchesFlowDownloadOption,
  matchesFlowImageDownloadOption,
  normalizeFlowImageOutputCount,
  type FlowDownloadResolution,
  type FlowImageAspectRatio,
  type FlowImageDownloadResolution,
  type FlowImageThinkingLevel,
  type FlowMediaType,
} from './src/lib/flowVideoDownload.js';
import {
  classifyFlowError,
  isCdpOrBrowserCrashError,
  isFlowUnusualActivityError,
  normalizeSelfHealConfig,
  type FlowExecutionStage
} from './src/lib/flowPoolErrorClassifier.js';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const aiVideoTaskDir = path.join(__dirname, 'task_ai_video');
export const aiVideoHistoryDir = path.join(aiVideoTaskDir, 'history');
export const videoDownloadDir = path.join(__dirname, 'download', 'videos');
export const videoThumbDir = path.join(__dirname, 'thumbnails', 'videos');
const debugDir = path.join(__dirname, 'debug_screenshots');

[aiVideoTaskDir, aiVideoHistoryDir, videoDownloadDir, videoThumbDir, debugDir].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

export const DEFAULT_FLOW_CONCURRENCY = 2;
export const MAX_FLOW_CONCURRENCY = 5;

export function getFlowLaneProjectName(laneIndex: number): string {
  const safeIndex = Math.max(0, Math.floor(Number.isFinite(laneIndex) ? laneIndex : 0));
  return safeIndex === 0 ? 'Archive' : `Archive-${safeIndex + 1}`;
}

export function normalizeFlowConcurrency(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_FLOW_CONCURRENCY;
  return Math.max(1, Math.min(MAX_FLOW_CONCURRENCY, Math.floor(parsed)));
}

export const aiVideoJobProgress = new Map<string, { completed: number; total: number; status: string; message?: string }>();
export const cancelledAiVideoJobs = new Set<string>();

const runningServerAiVideoJobs = new Set<string>();
const dispatchedServerAiVideoJobs = new Set<string>();
let lastHeartbeat = Date.now();

export function markServerAiVideoDispatched(jobId: string): void {
  if (jobId) dispatchedServerAiVideoJobs.add(jobId);
}

export function clearServerAiVideoDispatched(jobId: string): void {
  if (jobId) dispatchedServerAiVideoJobs.delete(jobId);
}

function randomInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

interface RectBox {
  x: number;
  y: number;
  width?: number;
  height?: number;
}

interface WorkerFlowOptions {
  serverUrl: string;
  downloadDirectory: string;
  onVideo: (file: string, taskIndex?: number, mediaType?: FlowMediaType) => Promise<void>;
}

const lastMousePointByInput = new WeakMap<object, { x: number; y: number }>();

function pickHumanTargetPoint(rect: RectBox): { x: number; y: number } {
  const maxOffsetX = rect.width && rect.width > 12 ? Math.min(6, Math.floor(rect.width * 0.2)) : 2;
  const maxOffsetY = rect.height && rect.height > 12 ? Math.min(4, Math.floor(rect.height * 0.2)) : 2;
  const offsetX = maxOffsetX > 0 ? randomInt(-maxOffsetX, maxOffsetX) : 0;
  const offsetY = maxOffsetY > 0 ? randomInt(-maxOffsetY, maxOffsetY) : 0;
  return {
    x: Math.max(1, Math.round(rect.x + offsetX)),
    y: Math.max(1, Math.round(rect.y + offsetY))
  };
}

async function moveTo(Input: any, rect: RectBox) {
  const target = pickHumanTargetPoint(rect);
  const start = lastMousePointByInput.get(Input) || {
    x: randomInt(240, 780),
    y: randomInt(220, 580)
  };
  const dist = Math.hypot(target.x - start.x, target.y - start.y);

  if (dist >= 12) {
    const steps = Math.max(6, Math.min(12, Math.round(dist / 55) + randomInt(3, 5)));
    // 二次贝塞尔控制点：模拟自然轻微弧线手腕轨迹
    const midX = (start.x + target.x) / 2 + randomInt(-28, 28);
    const midY = (start.y + target.y) / 2 + randomInt(-22, 22);

    for (let step = 1; step <= steps; step++) {
      const linearT = step / steps;
      // ease-in-out 速度曲线（起止慢、中段快）
      const t = linearT < 0.5
        ? 2 * linearT * linearT
        : 1 - Math.pow(-2 * linearT + 2, 2) / 2;
      const inv = 1 - t;
      const jitterX = step < steps ? randomInt(-1, 1) : 0;
      const jitterY = step < steps ? randomInt(-1, 1) : 0;
      const x = Math.max(1, Math.round(inv * inv * start.x + 2 * inv * t * midX + t * t * target.x + jitterX));
      const y = Math.max(1, Math.round(inv * inv * start.y + 2 * inv * t * midY + t * t * target.y + jitterY));
      await Input.dispatchMouseEvent({ type: 'mouseMoved', x, y });
      await new Promise(r => setTimeout(r, randomInt(10, 24)));
    }
  } else {
    await Input.dispatchMouseEvent({ type: 'mouseMoved', ...target });
  }

  lastMousePointByInput.set(Input, target);
  return target;
}

async function click(Input: any, rect: RectBox) {
  const point = await moveTo(Input, rect);
  await new Promise(r => setTimeout(r, randomInt(35, 90)));
  await Input.dispatchMouseEvent({ type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await new Promise(r => setTimeout(r, randomInt(45, 115)));
  await Input.dispatchMouseEvent({ type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

/**
 * 级联菜单专用安全移动：
 * - 不走带大幅上下随机弧度的贝塞尔曲线，避免从一级「下载」移向二级分辨率菜单时半路扫过相邻一级菜单项把子菜单划关；
 * - corridorFirst=true 时采用“先水平移入子菜单 X 走廊，再垂直滑向目标项”的标准级联菜单路径。
 */
async function moveToMenuTarget(Input: any, rect: RectBox, options?: { corridorFirst?: boolean }) {
  const target = {
    x: Math.max(1, Math.round(rect.x + randomInt(-2, 2))),
    y: Math.max(1, Math.round(rect.y + randomInt(-1, 1)))
  };
  const start = lastMousePointByInput.get(Input) || { x: target.x, y: target.y };

  const moveLinear = async (from: { x: number; y: number }, to: { x: number; y: number }, steps: number) => {
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      const x = Math.max(1, Math.round(from.x + (to.x - from.x) * t));
      const y = Math.max(1, Math.round(from.y + (to.y - from.y) * t));
      await Input.dispatchMouseEvent({ type: 'mouseMoved', x, y });
      await new Promise(r => setTimeout(r, randomInt(8, 16)));
    }
  };

  if (options?.corridorFirst && Math.abs(target.x - start.x) >= 24) {
    // 水平先离开一级菜单进入二级菜单 X 区域，再垂直对齐目标按钮
    const corner = { x: target.x, y: start.y };
    await moveLinear(start, corner, 4);
    if (Math.abs(target.y - start.y) >= 4) {
      await moveLinear(corner, target, 3);
    }
  } else {
    const dist = Math.hypot(target.x - start.x, target.y - start.y);
    if (dist >= 8) {
      await moveLinear(start, target, Math.max(2, Math.min(5, Math.round(dist / 60) + 2)));
    } else {
      await Input.dispatchMouseEvent({ type: 'mouseMoved', ...target });
    }
  }

  lastMousePointByInput.set(Input, target);
  return target;
}

async function clickMenuTarget(Input: any, rect: RectBox, options?: { corridorFirst?: boolean }) {
  const point = await moveToMenuTarget(Input, rect, options);
  await new Promise(r => setTimeout(r, randomInt(25, 55)));
  await Input.dispatchMouseEvent({ type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await new Promise(r => setTimeout(r, randomInt(35, 75)));
  await Input.dispatchMouseEvent({ type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

export async function trackFlowVideoGeneration(Runtime: any) {
  const tracker = await Runtime.evaluate({
    expression: `(() => {
      const gridEntries = 'flow-grid-tile-container';
      const cardSelector = document.querySelector(gridEntries) || !document.querySelector('flow-tile-container')
        ? gridEntries : 'flow-tile-container';
      const cards = () => Array.from(document.querySelectorAll(cardSelector));
      const originalCards = new Set(cards());
      const knownMedia = new Set();
      const candidates = new Set();
      const videoTile = card => card.querySelector('flow-video-tile');
      const mediaKeys = card => Array.from(card.querySelectorAll('video[src], video source[src], img.thumbnail[src], flow-image-tile img[src]'))
        .flatMap(item => {
          try {
            const src = item.getAttribute('src');
            if (!src) return [];
            const url = new URL(src, location.href);
            if (url.protocol !== 'https:' && url.protocol !== 'http:') return [];
            const path = url.hostname === 'flow.google.com' && url.pathname.startsWith('/api/')
              ? url.pathname.split('=')[0] : url.pathname;
            return [url.origin + path];
          } catch { return []; }
        });
      const menuOf = card => videoTile(card)?.querySelector('flow-video-hotbar button.mat-mdc-menu-trigger');
      const failureOf = card => {
        if (!videoTile(card)) return undefined;
        const errorTile = card.querySelector('flow-error-tile');
        const title = errorTile?.querySelector('.error-title');
        if (!title || title.checkVisibility?.({ visibilityProperty: true }) === false) return undefined;
        const detail = errorTile.querySelector('.error-message-text') || errorTile.querySelector('.error-subtitle');
        return (detail?.textContent || title.textContent || '失败').replace(/\\s+/g, ' ').trim() || '失败';
      };
      const isGenerating = card => !!card.querySelector(
        'flow-generating-tile, flow-pending-tile, flow-generation-placeholder, flow-video-placeholder, .generation-progress, [aria-busy="true"], [role="progressbar"][aria-valuenow]'
      ) || /^(?:正在生成|生成中|排队中|generating(?: video)?|rendering(?: video)?|queued)[\\s.…0-9%]*$/i.test(card.getAttribute('aria-label') || '');
      const isEmptyVideoPlaceholder = card => !card.querySelector('flow-image-tile, [src]') &&
        (videoTile(card) && !menuOf(card) || card.firstElementChild?.matches('flow-tile-container') && !videoTile(card));
      const ready = card => {
        const tile = videoTile(card);
        if (!tile || !menuOf(card) || isGenerating(card)) return false;
        return Array.from(tile.querySelectorAll('video, img.thumbnail')).some(media => (
          media.matches('video') ? media.readyState >= 2 && media.videoWidth > 0 :
          media.complete && media.naturalWidth > 0
        )) && mediaKeys(tile).length > 0;
      };
      const scan = () => {
        for (const card of originalCards) for (const key of mediaKeys(card)) knownMedia.add(key);
        const entries = cards();
        const isOld = card => originalCards.has(card) || mediaKeys(card).some(key => knownMedia.has(key));
        const oldBoundary = entries.findIndex(isOld);
        const newLeadingCards = oldBoundary >= 0 ? entries.slice(0, oldBoundary) : originalCards.size ? [] : entries;
        const liveCards = new Set(newLeadingCards);
        for (const card of candidates) {
          if (!liveCards.has(card) || isOld(card) || (card.querySelector('flow-image-tile') && !videoTile(card))) candidates.delete(card);
        }
        for (const card of newLeadingCards) {
          if (isOld(card) || (card.querySelector('flow-image-tile') && !videoTile(card))) continue;
          if (isGenerating(card) || isEmptyVideoPlaceholder(card) || failureOf(card)) candidates.add(card);
        }
        const readyCards = [];
        const readyMedia = new Set();
        let pendingVideo = false;
        for (const card of newLeadingCards) {
          if (!candidates.has(card) || !videoTile(card)) continue;
          const failure = failureOf(card);
          if (failure) return { readyCount: 0, failure };
          if (!ready(card)) {
            pendingVideo = true;
            continue;
          }
          const keys = mediaKeys(videoTile(card));
          if (!keys.some(key => readyMedia.has(key))) readyCards.push(card);
          for (const key of keys) readyMedia.add(key);
        }
        return { readyCount: readyCards.length, card: readyCards.length === 1 && !pendingVideo ? readyCards[0] : undefined };
      };
      scan();
      const observer = new MutationObserver(records => {
        // Flow can swap a rendering placeholder for a new component in the same slot.
        for (const record of records) {
          if (record.type !== 'childList') continue;
          const removed = Array.from(record.removedNodes).filter(node => candidates.has(node));
          const inserted = Array.from(record.addedNodes).filter(node => node.matches?.(cardSelector));
          if (removed.length === 1 && inserted.length === 1 && !originalCards.has(inserted[0])) {
            candidates.add(inserted[0]);
          }
        }
        scan();
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label', 'aria-busy', 'src'] });
      return {
        locate() {
          const { card, readyCount, failure } = scan();
          if (failure) return { status: 'failed', failure };
          if (readyCount > 1) return { status: 'ambiguous', readyCount };
          if (!card) return { status: 'waiting' };
          card.scrollIntoView({ block: 'center' });
          const box = videoTile(card).getBoundingClientRect();
          if (box.width <= 0 || box.height <= 0) return { status: 'waiting' };
          return { status: 'ready', tileRect: { x: box.left + box.width / 2, y: box.top + box.height / 2 } };
        },
        openMenu() {
          const { card } = scan();
          if (!card) return false;
          const button = menuOf(card);
          const box = button.getBoundingClientRect();
          if (button.disabled || button.getAttribute('aria-disabled') === 'true' || box.width <= 0 || box.height <= 0 ||
              button.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return false;
          button.click();
          return true;
        },
        dispose() { observer.disconnect(); }
      };
    })()`,
    returnByValue: false
  });
  const objectId = tracker.result?.objectId;
  if (!objectId || tracker.exceptionDetails) throw new Error('无法记录 Flow 生成前的视频卡片');

  async function call(method: 'locate' | 'openMenu' | 'dispose') {
    const response = await Runtime.callFunctionOn({
      objectId, functionDeclaration: `function() { return this.${method}(); }`, returnByValue: true, userGesture: method === 'openMenu'
    });
    if (response.exceptionDetails) throw new Error('Flow 任务卡片跟踪已中断');
    return response.result?.value;
  }
  return {
    locate: () => call('locate') as Promise<{ status: 'ready' | 'waiting' | 'ambiguous' | 'failed'; tileRect?: RectBox; readyCount?: number; failure?: string }>,
    openMenu: () => call('openMenu') as Promise<boolean>,
    async dispose() {
      await call('dispose').catch(() => {});
      await Runtime.releaseObject({ objectId }).catch(() => {});
    }
  };
}

/**
 * 解析本地参考图路径（兼容 /uploads/、/downloads/ 及远程主节点拉取）
 */
async function resolveReferenceImagePath(imgUrl: string, serverUrl?: string, worker?: WorkerFlowOptions): Promise<string> {
  if (!imgUrl) return '';
  if (worker) {
    const server = new URL(worker.serverUrl);
    const url = new URL(imgUrl, server);
    const extension = path.extname(url.pathname).toLowerCase();
    if (url.origin !== server.origin || !/^\/(uploads|downloads)\//.test(url.pathname) ||
        !['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(extension)) {
      throw new Error('参考图必须是服务器素材库中的图片');
    }
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) {
      throw new Error(`无法下载服务器参考图 (${response.status})`);
    }
    const refTmpDir = path.join(worker.downloadDirectory, '.ref_tmp');
    if (!fs.existsSync(refTmpDir)) fs.mkdirSync(refTmpDir, { recursive: true });
    const localPath = path.join(refTmpDir, `ref_${randomUUID()}${extension}`);
    await fs.promises.writeFile(localPath, Buffer.from(await response.arrayBuffer()));
    return localPath;
  }
  if (imgUrl.startsWith('http')) {
    try {
      const res = await fetch(imgUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = await res.arrayBuffer();
      const tempPath = path.join(os.tmpdir(), `flow_ref_${Date.now()}_${randomUUID().slice(0, 8)}_${path.basename(imgUrl.split('?')[0])}`);
      fs.writeFileSync(tempPath, Buffer.from(buffer));
      return tempPath;
    } catch (e: any) {
      console.error(`[FlowAI] 下载远程参考图失败: ${e.message}`);
      return '';
    }
  }

  let localPath = '';
  let fallbackDir = '';
  if (imgUrl.startsWith('/uploads/')) {
    localPath = path.join(__dirname, 'uploads', imgUrl.replace('/uploads/', ''));
    fallbackDir = path.join(__dirname, 'uploads');
  } else if (imgUrl.startsWith('/downloads/')) {
    localPath = path.join(__dirname, 'download', imgUrl.replace('/downloads/', ''));
    fallbackDir = path.join(__dirname, 'download');
  } else {
    const rel = imgUrl.startsWith('/') ? imgUrl.slice(1) : imgUrl;
    localPath = path.resolve(__dirname, rel);
  }

  if (fallbackDir && !fs.existsSync(localPath)) {
    const candidate = path.join(fallbackDir, path.basename(imgUrl));
    if (fs.existsSync(candidate)) localPath = candidate;
  }

  if (!fs.existsSync(localPath) && serverUrl) {
    const downloadUrl = serverUrl.replace(/\/$/, '') + '/' + (imgUrl.startsWith('/') ? imgUrl.slice(1) : imgUrl);
    try {
      const res = await fetch(downloadUrl);
      if (res.ok) {
        const buffer = await res.arrayBuffer();
        const tempPath = path.join(os.tmpdir(), `flow_ref_${Date.now()}_${randomUUID().slice(0, 8)}_${path.basename(imgUrl)}`);
        fs.writeFileSync(tempPath, Buffer.from(buffer));
        localPath = tempPath;
      }
    } catch (e: any) {
      console.error(`[FlowAI] 从主服务器拉取参考图失败: ${e.message}`);
    }
  }

  return fs.existsSync(localPath) ? localPath : '';
}

/**
 * 为下载完成的视频截取首帧生成缩略图
 */
export async function generateVideoThumbnail(videoFullPath: string, thumbFullPath: string) {
  const thumbDir = path.dirname(thumbFullPath);
  if (!fs.existsSync(thumbDir)) fs.mkdirSync(thumbDir, { recursive: true });

  const tryFfmpeg = async (binPath: string) => {
    await execFileAsync(binPath, [
      '-ss', '00:00:00.500',
      '-i', videoFullPath,
      '-vframes', '1',
      '-q:v', '2',
      '-y',
      thumbFullPath
    ]);
  };

  try {
    await tryFfmpeg('ffmpeg');
  } catch (e) {
    try {
      await tryFfmpeg(ffmpegInstaller.path);
    } catch (err: any) {
      console.warn(`[FlowAI] 生成视频缩略图失败: ${err.message}`);
    }
  }
}

/**
 * 监控系统下载目录新产生的视频文件 (.mp4 / .webm / .mov) 并移动到目标视频库目录
 */
async function waitForAndMoveVideoDownload(
  clickTime: number,
  systemDownloadsDir: string,
  userVideoDownloadDir: string,
  existingFiles: Set<string>,
  resolution: FlowDownloadResolution,
  checkCancel?: () => void
): Promise<string[]> {
  console.log(`[FlowAI-下载监控] 正在监听下载目录: ${systemDownloadsDir} -> ${userVideoDownloadDir}`);
  let attempts = 0;
  const movedFiles: string[] = [];
  const maxWaitSeconds = resolution === '4K' ? 600 : resolution === '1080p' ? 300 : 90;

  if (!fs.existsSync(userVideoDownloadDir)) {
    fs.mkdirSync(userVideoDownloadDir, { recursive: true });
  }

  while (attempts < maxWaitSeconds) {
    if (checkCancel) checkCancel();
    await new Promise(r => setTimeout(r, 1000));
    attempts++;

    try {
      if (!fs.existsSync(systemDownloadsDir)) continue;

      const currentFiles = fs.readdirSync(systemDownloadsDir);
      let newestFile: string | null = null;
      let newestTime = 0;
      let isDownloading = false;

      for (const file of currentFiles) {
        if (existingFiles.has(file) || file.startsWith('.')) continue;

        if (
          file.endsWith('.crdownload') ||
          file.endsWith('.part') ||
          file.endsWith('.tmp') ||
          file.includes('.com.google.Chrome')
        ) {
          try {
            const fp = path.join(systemDownloadsDir, file);
            const stat = fs.statSync(fp);
            const fileTime = Math.max(stat.ctimeMs, stat.mtimeMs, stat.birthtimeMs || 0);
            if (fileTime > clickTime - 60000) {
              isDownloading = true;
            }
          } catch (e) {
            isDownloading = true;
          }
          continue;
        }

        const isGif = /\.gif$/i.test(file);
        if (!/\.(mp4|webm|mov)$/i.test(file) && !(resolution === '270p' && isGif)) continue;

        const fp = path.join(systemDownloadsDir, file);
        try {
          const stat = fs.statSync(fp);
          if (stat.size <= 0) continue;
          const fileTime = Math.max(stat.ctimeMs, stat.mtimeMs, stat.birthtimeMs || 0);
          if (fileTime > newestTime) {
            newestTime = fileTime;
            newestFile = file;
          }
        } catch (e) {}
      }

      if (isDownloading) {
        if (attempts % 5 === 0) {
          console.log(`[FlowAI-下载监控] 检测到浏览器正在下载视频临时文件... (${attempts}s)`);
        }
        continue;
      }

      if (newestFile && newestTime >= clickTime - 1000) {
        console.log(`[FlowAI-下载监控] ✅ 检测到新下载的视频文件: ${newestFile}`);
        await new Promise(r => setTimeout(r, 2500)); // 等待文件句柄释放

        const oldPath = path.join(systemDownloadsDir, newestFile);
        const ext = path.extname(newestFile).toLowerCase();
        const targetFilename = `flow_video_${Date.now()}_${randomInt(100, 999)}${ext === '.gif' ? '.mp4' : ext}`;
        const newPath = path.join(userVideoDownloadDir, targetFilename);

        if (fs.existsSync(oldPath)) {
          if (ext === '.gif') {
            await convertFlowGif(oldPath, newPath);
          } else {
            try {
              fs.renameSync(oldPath, newPath);
            } catch (e) {
              fs.copyFileSync(oldPath, newPath);
              fs.unlinkSync(oldPath);
            }
          }
          console.log(`[FlowAI-下载监控] 📦 视频已移入视频库目录: ${newPath}`);
          movedFiles.push(targetFilename);
          return movedFiles;
        }
      }
    } catch (err: any) {
      if (err instanceof FlowGifConversionError) throw err;
      console.warn(`[FlowAI-下载监控] 扫描异常: ${err.message}`);
    }
  }

  return movedFiles;
}

class FlowGifConversionError extends Error {}

export async function convertFlowGif(gifPath: string, videoPath: string) {
  try {
    await execFileAsync(ffmpegInstaller.path, [
      '-v', 'error', '-ignore_loop', '1', '-i', gifPath, '-an',
      '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', videoPath
    ]);
  } catch (error) {
    await fs.promises.rm(videoPath, { force: true }).catch(console.error);
    throw new FlowGifConversionError('270p GIF 已下载，但转换为 MP4 失败', { cause: error });
  }
}

/**
 * 校验下载到的视频/GIF 文件魔数与大小，防止误把 HTML 登录页或 JSON 错误响应存进视频库
 */
function validateDownloadedMediaFile(
  filePath: string,
  resolution: FlowDownloadResolution
): { valid: boolean; ext: '.mp4' | '.webm' | '.gif'; size: number; reason?: string } {
  if (!fs.existsSync(filePath)) {
    return { valid: false, ext: '.mp4', size: 0, reason: '文件不存在' };
  }
  const stat = fs.statSync(filePath);
  const minBytes = resolution === '270p' ? 4096 : 16384;
  if (stat.size < minBytes) {
    return { valid: false, ext: '.mp4', size: stat.size, reason: `文件过小 (${stat.size} 字节)` };
  }

  const fd = fs.openSync(filePath, 'r');
  const header = Buffer.alloc(32);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, header, 0, 32, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (bytesRead < 12) {
    return { valid: false, ext: '.mp4', size: stat.size, reason: '文件头不完整' };
  }

  const textHead = header.toString('utf8', 0, Math.min(bytesRead, 24)).trimStart().toLowerCase();
  if (textHead.startsWith('<!doctype') || textHead.startsWith('<html') || textHead.startsWith('<?xml') || textHead.startsWith('{')) {
    return { valid: false, ext: '.mp4', size: stat.size, reason: '返回内容为网页或 JSON 而非视频流' };
  }

  const ascii04 = header.toString('ascii', 0, 4);
  const ascii48 = header.toString('ascii', 4, 8);
  if (ascii04 === 'GIF8') {
    if (resolution === '270p') {
      return { valid: true, ext: '.gif', size: stat.size };
    }
    return { valid: false, ext: '.gif', size: stat.size, reason: '返回了 GIF 而非目标视频' };
  }
  if (ascii48 === 'ftyp' || ascii48 === 'moov' || ascii48 === 'mdat' || ascii48 === 'wide' || ascii48 === 'free') {
    return { valid: true, ext: '.mp4', size: stat.size };
  }
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    return { valid: true, ext: '.webm', size: stat.size };
  }
  return { valid: false, ext: '.mp4', size: stat.size, reason: `未知媒体文件头 (${header.subarray(0, 8).toString('hex')})` };
}

function validateDownloadedImageFile(filePath: string): { valid: boolean; ext: string; size: number; reason?: string } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { valid: false, ext: '.png', size: 0, reason: '文件不存在' };
  }
  if (stat.size < 2048) {
    return { valid: false, ext: '.png', size: stat.size, reason: `图片文件过小 (${stat.size} B)` };
  }

  const header = Buffer.alloc(16);
  const fd = fs.openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, header, 0, 16, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (bytesRead < 12) {
    return { valid: false, ext: '.png', size: stat.size, reason: '图片文件头不完整' };
  }

  const textHead = header.toString('utf8', 0, Math.min(bytesRead, 16)).trimStart().toLowerCase();
  if (textHead.startsWith('<!doctype') || textHead.startsWith('<html') || textHead.startsWith('<?xml') || textHead.startsWith('{')) {
    return { valid: false, ext: '.png', size: stat.size, reason: '返回内容为网页或 JSON 而非图片' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
  ) {
    return { valid: true, ext: '.png', size: stat.size };
  }
  // JPEG: FF D8 FF
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { valid: true, ext: '.jpg', size: stat.size };
  }
  // WebP: RIFF....WEBP
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') {
    return { valid: true, ext: '.webp', size: stat.size };
  }
  return { valid: false, ext: '.png', size: stat.size, reason: `未知图片文件头 (${header.subarray(0, 8).toString('hex')})` };
}

/**
 * 在浏览器上下文内通过 fetch + 分片流式读取下载直链（自动复用 Chrome Cookie、TLS 与代理，并支持 blob: URL）
 */
async function downloadUrlViaBrowserContext(
  Runtime: any,
  url: string,
  destPartPath: string,
  checkCancel?: () => void
): Promise<void> {
  checkCancel?.();
  const handle = await Runtime.evaluate({
    expression: `(async () => {
      try {
        const res = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
        if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (contentType.includes('text/html') || contentType.includes('application/json')) {
          return { ok: false, error: '非视频 Content-Type: ' + contentType };
        }
        const blob = await res.blob();
        if (!blob || blob.size < 4096) {
          return { ok: false, error: '响应体过小: ' + (blob?.size || 0) };
        }
        return { ok: true, size: blob.size, contentType, blob };
      } catch (err) {
        return { ok: false, error: String(err?.message || err) };
      }
    })()`,
    awaitPromise: true,
    returnByValue: false
  });

  const objectId = handle.result?.objectId;
  if (!objectId || handle.exceptionDetails) {
    throw new Error('浏览器上下文直链请求异常');
  }

  try {
    const metaRes = await Runtime.callFunctionOn({
      objectId,
      functionDeclaration: `function() { return { ok: this.ok, size: this.size || 0, contentType: this.contentType || '', error: this.error || '' }; }`,
      returnByValue: true
    });
    const meta = metaRes.result?.value;
    if (!meta?.ok || !meta.size) {
      throw new Error(meta?.error || '浏览器 fetch 未返回有效视频数据');
    }

    const chunkSize = 2 * 1024 * 1024; // 2MB 分片，避免单次 CDP 传参过大
    const writeStream = fs.createWriteStream(destPartPath);
    try {
      for (let offset = 0; offset < meta.size; offset += chunkSize) {
        checkCancel?.();
        const end = Math.min(meta.size, offset + chunkSize);
        const chunkRes = await Runtime.callFunctionOn({
          objectId,
          functionDeclaration: `function(start, finish) {
            return new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => {
                const str = String(reader.result || '');
                const comma = str.indexOf(',');
                resolve(comma >= 0 ? str.slice(comma + 1) : '');
              };
              reader.onerror = () => reject(reader.error || new Error('FileReader error'));
              reader.readAsDataURL(this.blob.slice(start, finish));
            });
          }`,
          arguments: [{ value: offset }, { value: end }],
          awaitPromise: true,
          returnByValue: true
        });
        if (chunkRes.exceptionDetails) {
          throw new Error('分片读取浏览器视频流失败');
        }
        const b64: string = chunkRes.result?.value || '';
        if (b64) {
          const buf = Buffer.from(b64, 'base64');
          if (!writeStream.write(buf)) {
            await new Promise<void>(resolve => writeStream.once('drain', resolve));
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        writeStream.on('error', reject);
        writeStream.end(() => resolve());
      });
    } catch (writeErr) {
      writeStream.destroy();
      throw writeErr;
    }
  } finally {
    await Runtime.releaseObject({ objectId }).catch(() => {});
  }
}

/**
 * 由 Node 侧携带 Chrome Cookie 直接流式拉取视频直链（不受跨域 CORS 限制，内置 3 次重试）
 */
async function downloadUrlViaNodeWithCookies(
  client: any,
  url: string,
  destPartPath: string,
  checkCancel?: () => void
): Promise<void> {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Node 直链下载仅支持 HTTP/HTTPS 协议');
  }

  let cookieHeader = '';
  try {
    const cookieRes = await client.Network.getCookies({ urls: [url, 'https://flow.google.com/'] });
    const cookies = Array.isArray(cookieRes?.cookies) ? cookieRes.cookies : [];
    const seen = new Set<string>();
    const pairs: string[] = [];
    for (const c of cookies) {
      if (!c?.name || seen.has(c.name)) continue;
      seen.add(c.name);
      pairs.push(`${c.name}=${c.value}`);
    }
    cookieHeader = pairs.join('; ');
  } catch {}

  let userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  try {
    const uaRes = await client.Runtime.evaluate({ expression: 'navigator.userAgent', returnByValue: true });
    if (uaRes?.result?.value) userAgent = String(uaRes.result.value);
  } catch {}

  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    checkCancel?.();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const headers: Record<string, string> = {
        'User-Agent': userAgent,
        'Referer': 'https://flow.google.com/',
        'Accept': '*/*'
      };
      if (cookieHeader) headers['Cookie'] = cookieHeader;

      const res = await fetch(url, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/html') || contentType.includes('application/json')) {
        throw new Error(`非视频 Content-Type: ${contentType}`);
      }
      if (!res.body) {
        throw new Error('响应体为空');
      }

      const writeStream = fs.createWriteStream(destPartPath);
      const reader = res.body.getReader();
      try {
        while (true) {
          checkCancel?.();
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            if (!writeStream.write(Buffer.from(value))) {
              await new Promise<void>(resolve => writeStream.once('drain', resolve));
            }
          }
        }
        await new Promise<void>((resolve, reject) => {
          writeStream.on('error', reject);
          writeStream.end(() => resolve());
        });
      } catch (streamErr) {
        reader.cancel().catch(() => {});
        writeStream.destroy();
        throw streamErr;
      }
      return;
    } catch (err: any) {
      lastError = err instanceof Error ? err : new Error(String(err));
      await fs.promises.rm(destPartPath, { force: true }).catch(() => {});
      if (lastError.message === 'CANCELLED') throw lastError;
      if (attempt < 3) {
        await new Promise(r => setTimeout(r, attempt * 1500));
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError || new Error('Node 直链下载失败');
}

/**
 * 方案 A 核心：直接拉取 Flow 视频直链并落盘至视频库（优先浏览器上下文复用代理/Cookie，跨域受限时自动降级 Node 带 Cookie 拉取）
 */
async function downloadFlowMediaDirectly(
  client: any,
  url: string,
  userVideoDir: string,
  resolution: FlowDownloadResolution,
  checkCancel?: () => void
): Promise<string> {
  if (!fs.existsSync(userVideoDir)) {
    fs.mkdirSync(userVideoDir, { recursive: true });
  }
  const tempPartPath = path.join(userVideoDir, `.tmp_direct_${randomUUID().slice(0, 8)}.part`);
  try {
    let browserErr: string | null = null;
    try {
      await downloadUrlViaBrowserContext(client.Runtime, url, tempPartPath, checkCancel);
    } catch (err: any) {
      if (err?.message === 'CANCELLED') throw err;
      browserErr = err?.message || String(err);
      await fs.promises.rm(tempPartPath, { force: true }).catch(() => {});
      if (!/^https?:\/\//i.test(url)) {
        throw new Error(`浏览器直链拉取失败: ${browserErr}`);
      }
      console.log(`[FlowAI-直链拉取] 浏览器上下文 fetch 受限 (${browserErr})，切换 Node 携带 Cookie 直连拉取...`);
      await downloadUrlViaNodeWithCookies(client, url, tempPartPath, checkCancel);
    }

    const check = validateDownloadedMediaFile(tempPartPath, resolution);
    if (!check.valid) {
      throw new Error(`直链内容校验失败 (${check.reason || '非有效视频'})`);
    }

    const targetFilename = `flow_video_${Date.now()}_${randomInt(100, 999)}${check.ext === '.gif' ? '.mp4' : check.ext}`;
    const targetPath = path.join(userVideoDir, targetFilename);

    if (check.ext === '.gif') {
      await convertFlowGif(tempPartPath, targetPath);
      await fs.promises.rm(tempPartPath, { force: true }).catch(() => {});
    } else {
      try {
        fs.renameSync(tempPartPath, targetPath);
      } catch {
        fs.copyFileSync(tempPartPath, targetPath);
        await fs.promises.rm(tempPartPath, { force: true }).catch(() => {});
      }
    }

    console.log(`[FlowAI-直链拉取] ✅ 视频直链已落盘 (${(check.size / 1024 / 1024).toFixed(2)} MB): ${targetFilename}`);
    return targetFilename;
  } catch (err) {
    await fs.promises.rm(tempPartPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function downloadFlowImageDirectly(
  client: any,
  url: string,
  userImageDir: string,
  checkCancel?: () => void
): Promise<string> {
  if (!fs.existsSync(userImageDir)) {
    fs.mkdirSync(userImageDir, { recursive: true });
  }
  const tempPartPath = path.join(userImageDir, `.tmp_img_${randomUUID().slice(0, 8)}.part`);
  try {
    try {
      await downloadUrlViaBrowserContext(client.Runtime, url, tempPartPath, checkCancel);
    } catch (err: any) {
      if (err?.message === 'CANCELLED') throw err;
      const browserErr = err?.message || String(err);
      await fs.promises.rm(tempPartPath, { force: true }).catch(() => {});
      if (!/^https?:\/\//i.test(url)) {
        throw new Error(`浏览器图片直链拉取失败: ${browserErr}`);
      }
      console.log(`[FlowAI-生图直链] 浏览器上下文 fetch 受限 (${browserErr})，切换 Node 携带 Cookie 拉取...`);
      await downloadUrlViaNodeWithCookies(client, url, tempPartPath, checkCancel);
    }

    const check = validateDownloadedImageFile(tempPartPath);
    if (!check.valid) {
      throw new Error(`图片直链校验失败 (${check.reason || '非有效图片'})`);
    }

    const targetFilename = `flow_image_${Date.now()}_${randomInt(100, 999)}${check.ext}`;
    const targetPath = path.join(userImageDir, targetFilename);
    try {
      fs.renameSync(tempPartPath, targetPath);
    } catch {
      fs.copyFileSync(tempPartPath, targetPath);
      await fs.promises.rm(tempPartPath, { force: true }).catch(() => {});
    }

    console.log(`[FlowAI-生图直链] ✅ Flow 图片直链已落盘 (${(check.size / 1024).toFixed(0)} KB): ${targetFilename}`);
    return targetFilename;
  } catch (err) {
    await fs.promises.rm(tempPartPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 关闭页面上可能残存的 CDK 浮层遮罩
 */
async function closeOverlayIfPresent(Runtime: any, Input: any) {
  const backdropRes = await Runtime.evaluate({
    expression: `(() => {
      const bd = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing') || document.querySelector('.cdk-overlay-backdrop');
      if (!bd) return null;
      const r = bd.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: Math.max(20, r.left + 40), y: Math.max(20, r.top + 40), width: 30, height: 30 };
    })()`,
    returnByValue: true
  });
  if (backdropRes.result?.value) {
    await click(Input, backdropRes.result.value);
    await new Promise(r => setTimeout(r, randomInt(350, 650)));
  }
}

const flowDownloadMenuItems = `Array.from(document.querySelectorAll(
  '[role="menuitem"], [role="menuitemradio"], [role="option"], [role="menu"] button, [role="menu"] a, .mat-mdc-menu-item'
)).filter(item => !item.matches(':disabled, .mat-mdc-menu-item-disabled') &&
  !item.closest('[aria-disabled="true"], [inert], [data-state="closed"]') &&
  !item.matches('[aria-haspopup="menu"], [aria-expanded="true"]') &&
  item.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false &&
  item.getBoundingClientRect().width > 0 && item.getBoundingClientRect().height > 0
).map(item => ({ item, label: [item.innerText, item.getAttribute('aria-label'), item.getAttribute('title'),
  ...Array.from(item.children, child => child.innerText)].filter(Boolean).join(' ').trim() }))`;

/**
 * 打开一级菜单里的「下载」二级子菜单：
 * - 先直线悬停到「下载」项上并等待 300ms；如果 Angular Material 的 hover 机制已经把分辨率子菜单弹出，就不再补点（防止补点反而把刚弹出的子菜单点关）；
 * - 若未自动展开（或图片无二级子菜单直接下载），再安全点击一次「下载」。
 */
async function openFlowDownloadSubmenu(
  Runtime: any,
  Input: any,
  dlMenuRect: RectBox,
  mode: 'video' | 'image',
  checkCancel: () => void
): Promise<void> {
  checkCancel();
  await moveToMenuTarget(Input, dlMenuRect, { corridorFirst: false });
  await new Promise(r => setTimeout(r, 320));
  checkCancel();

  const submenuReadyRes = await Runtime.evaluate({
    expression: `(() => {
      const items = ${flowDownloadMenuItems};
      const pattern = ${mode === 'video'
        ? '/(?:720p|1080p|4k|2160p|gif|original|upscaled|原尺寸|原始|高清|超清)/i'
        : '/(?:1k|2k|4k|original|原图|原始|full|png|jpeg|jpg)/i'};
      return items.some(entry => pattern.test(entry.label));
    })()`,
    returnByValue: true
  });

  if (submenuReadyRes.result?.value === true) {
    return;
  }

  await clickMenuTarget(Input, dlMenuRect, { corridorFirst: false });
  await new Promise(r => setTimeout(r, 220));
}

/**
 * 等待目标二级菜单项动画停稳、校验 elementFromPoint 命中目标按钮（非透明遮罩），
 * 并通过一次性内存 click 事件监听器核验按钮真实收到点击，避免“点空导致菜单关掉却误以为点击成功”。
 */
async function clickStableSubmenuOption(
  Runtime: any,
  Input: any,
  targetLabel: string,
  checkCancel: () => void
): Promise<'clicked' | 'missed'> {
  // 1. 等待二级菜单弹出动画停稳（连续两次采样坐标变化 <= 2px）
  let stableRect: RectBox | null = null;
  let prevRect: RectBox | null = null;
  for (let s = 0; s < 4; s++) {
    checkCancel();
    const sampleRes = await Runtime.evaluate({
      expression: `(() => {
        const match = (${flowDownloadMenuItems}).find(entry => entry.label === ${JSON.stringify(targetLabel)});
        if (!match) return null;
        const r = match.item.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
      })()`,
      returnByValue: true
    });
    const curRect: RectBox | null = sampleRes.result?.value || null;
    if (!curRect) return 'missed';
    if (
      prevRect &&
      Math.abs(curRect.x - prevRect.x) <= 2 &&
      Math.abs(curRect.y - prevRect.y) <= 2 &&
      Math.abs((curRect.width || 0) - (prevRect.width || 0)) <= 2 &&
      Math.abs((curRect.height || 0) - (prevRect.height || 0)) <= 2
    ) {
      stableRect = curRect;
      break;
    }
    prevRect = curRect;
    stableRect = curRect;
    await new Promise(r => setTimeout(r, 120));
  }

  if (!stableRect || (stableRect.width || 0) <= 0 || (stableRect.height || 0) <= 0) {
    return 'missed';
  }

  // 2. 命中校验 + 在内存中挂一次性原生 click 监听器（不写任何 DOM 属性）
  const armRes = await Runtime.evaluate({
    expression: `(() => {
      const match = (${flowDownloadMenuItems}).find(entry => entry.label === ${JSON.stringify(targetLabel)});
      if (!match) return { found: false, hitsItem: false, rect: null };
      const { item } = match;
      const r = item.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return { found: false, hitsItem: false, rect: null };
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hitEl = document.elementFromPoint(cx, cy);
      const hitsItem = Boolean(hitEl && (hitEl === item || item.contains(hitEl) || hitEl.contains(item)));
      const state = { clicked: false };
      window.__flowDlClickProbe = state;
      item.addEventListener('click', () => { state.clicked = true; }, { capture: true, once: true });
      return {
        found: true,
        hitsItem,
        rect: { x: cx, y: cy, width: r.width, height: r.height }
      };
    })()`,
    returnByValue: true
  });

  const armed = armRes.result?.value;
  if (!armed?.found) return 'missed';

  // 3. 优先使用安全水平走廊轨迹 + 真实原生鼠标点击（isTrusted=true）
  if (armed.hitsItem && armed.rect) {
    await clickMenuTarget(Input, armed.rect, { corridorFirst: true });
    await new Promise(r => setTimeout(r, 260));
    const verifyRes = await Runtime.evaluate({
      expression: `(() => {
        const clicked = Boolean(window.__flowDlClickProbe?.clicked);
        try { delete window.__flowDlClickProbe; } catch {}
        const stillOpen = (${flowDownloadMenuItems}).some(entry => entry.label === ${JSON.stringify(targetLabel)});
        return { clicked, stillOpen };
      })()`,
      returnByValue: true
    });
    const verified = verifyRes.result?.value;
    if (verified?.clicked) {
      return 'clicked';
    }
    // 菜单已经关了但按钮根本没收到 click（失焦或点偏到透明遮罩），明确判为 missed 立即重开补点
    if (!verified?.stillOpen) {
      return 'missed';
    }
  } else {
    await Runtime.evaluate({ expression: `try { delete window.__flowDlClickProbe; } catch {}` }).catch(() => {});
  }

  // 4. 兜底：若目标菜单项仍在屏幕上，使用 userGesture=true 的 focus + Enter / item.click() 并核验
  const fallbackRes = await Runtime.evaluate({
    expression: `(() => {
      const match = (${flowDownloadMenuItems}).find(entry => entry.label === ${JSON.stringify(targetLabel)});
      if (!match) return { action: null };
      const { item } = match;
      const state = { clicked: false };
      window.__flowDlClickProbe = state;
      item.addEventListener('click', () => { state.clicked = true; }, { capture: true, once: true });
      if (item.matches('button, a[href]')) {
        item.focus({ preventScroll: true });
        if (item.isConnected && document.activeElement === item) return { action: 'focused' };
        if (!item.isConnected || item.checkVisibility?.({ visibilityProperty: true }) === false) return { action: null };
      }
      item.click();
      return { action: 'clicked', confirmed: state.clicked };
    })()`,
    returnByValue: true,
    userGesture: true
  });

  const fb = fallbackRes.result?.value;
  if (fb?.action === 'focused') {
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await Input.dispatchKeyEvent({ type: 'keyDown', text: '\r', unmodifiedText: '\r', ...enter });
    await Input.dispatchKeyEvent({ type: 'keyUp', ...enter });
    await new Promise(r => setTimeout(r, 220));
    const enterVerify = await Runtime.evaluate({
      expression: `(() => {
        const clicked = Boolean(window.__flowDlClickProbe?.clicked);
        try { delete window.__flowDlClickProbe; } catch {}
        const stillOpen = (${flowDownloadMenuItems}).some(entry => entry.label === ${JSON.stringify(targetLabel)});
        return { clicked, stillOpen };
      })()`,
      returnByValue: true
    });
    if (enterVerify.result?.value?.clicked || !enterVerify.result?.value?.stillOpen) {
      return 'clicked';
    }
    return 'missed';
  }
  await Runtime.evaluate({ expression: `try { delete window.__flowDlClickProbe; } catch {}` }).catch(() => {});
  return fb?.action === 'clicked' ? 'clicked' : 'missed';
}

export async function activateFlowDownloadOption(
  Runtime: any,
  Input: any,
  resolution: FlowDownloadResolution,
  checkCancel: () => void
): Promise<{ triggered: boolean; label: string; missedClick?: boolean }> {
  for (let attempt = 0; attempt < 12; attempt++) {
    checkCancel();
    const response = await Runtime.evaluate({
      expression: `(${flowDownloadMenuItems}).map(({ item, label }) => {
        const r = item.getBoundingClientRect();
        return { label, rect: { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height } };
      })`,
      returnByValue: true
    });
    const entries: Array<{ label: string; rect: RectBox }> = response.result?.value || [];
    const matched = entries.find(entry => matchesFlowDownloadOption(entry.label, resolution));
    if (matched) {
      const clickOutcome = await clickStableSubmenuOption(Runtime, Input, matched.label, checkCancel);
      if (clickOutcome === 'clicked') {
        return { triggered: true, label: matched.label };
      }
      return { triggered: false, label: matched.label, missedClick: true };
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Flow 未提供可用的 ${resolution} 下载选项，请检查模型和账号权限`);
}

export async function activateFlowImageDownloadOption(
  Runtime: any,
  Input: any,
  resolution: FlowImageDownloadResolution,
  checkCancel: () => void
): Promise<{ triggered: boolean; label: string; missedClick?: boolean }> {
  const fallbackOrder: FlowImageDownloadResolution[] =
    resolution === '4K' ? ['4K', '2K', '1K'] : resolution === '2K' ? ['2K', '1K', '4K'] : ['1K', '2K', '4K'];

  for (let attempt = 0; attempt < 10; attempt++) {
    checkCancel();
    const response = await Runtime.evaluate({
      expression: `(${flowDownloadMenuItems}).map(({ item, label }) => {
        const r = item.getBoundingClientRect();
        return { label, rect: { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height } };
      })`,
      returnByValue: true
    });
    const entries: Array<{ label: string; rect: RectBox }> = response.result?.value || [];

    // 若点击「下载」后菜单直接关闭且无二级分辨率选项，说明 Flow 已直接开始下载
    if (entries.length === 0 && attempt >= 2) {
      return { triggered: true, label: 'direct-download' };
    }

    let matched = entries.find(entry => matchesFlowImageDownloadOption(entry.label, resolution));
    if (!matched && attempt >= 5) {
      for (const altRes of fallbackOrder) {
        matched = entries.find(entry => matchesFlowImageDownloadOption(entry.label, altRes));
        if (matched) break;
      }
      if (!matched) {
        matched = entries.find(entry => /(?:original|原图|原始|full|png|jpeg|jpg|download|下载|下載)/i.test(entry.label));
      }
    }

    if (matched) {
      const clickOutcome = await clickStableSubmenuOption(Runtime, Input, matched.label, checkCancel);
      if (clickOutcome === 'clicked') {
        return { triggered: true, label: matched.label };
      }
      return { triggered: false, label: matched.label, missedClick: true };
    }
    await new Promise(resolve => setTimeout(resolve, 220));
  }
  return { triggered: false, label: '' };
}

async function checkFlowVerification(Runtime: any) {
  const result = await Runtime.evaluate({
    expression: `(() => {
      if (location.hostname === 'accounts.google.com' || location.pathname.startsWith('/sorry/')) return true;
      return Array.from(document.querySelectorAll('iframe[src*="/recaptcha/"][src*="/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]'))
        .some(frame => frame.checkVisibility({ visibilityProperty: true }) && frame.getBoundingClientRect().width > 0);
    })()`,
    returnByValue: true
  });
  if (result.result?.value) {
    throw new Error('请在这台电脑的 Flow 浏览器中完成 Google 登录或验证后重新提交任务');
  }
}

const FLOW_HOME_URL = 'https://flow.google.com/';

function isFlowPage(url: string) {
  return /^https:\/\/(?:flow\.google(?:\.com)?(?:[/?#]|$)|labs\.google\/(?:[^/?#]+\/)*flow(?:[/?#]|$))/.test(url);
}

async function readFlowProjects(Runtime: any, projectPath?: string, focusRename = false, projectName = 'Archive') {
  const targetProjectName = (projectName || 'Archive').trim() || 'Archive';
  const response = await Runtime.evaluate({
    expression: `(() => {
      const targetPath = ${JSON.stringify(projectPath ?? '')};
      const targetProjectName = ${JSON.stringify(targetProjectName)};
      const escapedProjectName = targetProjectName.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
      const rect = element => {
        if (!element || element.checkVisibility?.({ visibilityProperty: true }) === false) return null;
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0 ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
      };
      const label = element => [
        element.getAttribute('aria-label'),
        element.getAttribute('title'),
        element.getAttribute('mattooltip'),
        element.innerText
      ].filter(Boolean).join(' ').trim();
      const enabled = element => !element.matches(':disabled, [aria-disabled="true"]') && rect(element);
      const buttons = scope => Array.from(scope.querySelectorAll('button, [role="button"], a'));
      const links = Array.from(document.querySelectorAll('a[href*="/project/"]'));
      const titleOf = scope => scope.querySelector('.project-title-text, input.editable-text-input');
      const hasTargetTitle = element => (element?.value || element?.textContent || '').trim() === targetProjectName;
      const titleInput = document.querySelector('input.editable-text-input');
      const titleText = document.querySelector('.project-title-text');
      const workspaceReady = !!document.querySelector('.ProseMirror[role="textbox"]') &&
        !!document.querySelector('.settings-trigger-button');
      const needsLogin = location.hostname === 'accounts.google.com' || /^(?:sign in|登录)/i.test(document.title);
      const archiveWorkspace = hasTargetTitle(titleInput) || hasTargetTitle(titleText) || new RegExp('^' + escapedProjectName + '(?:$| [|–—-] )').test(document.title);
      const isProject = location.pathname.includes('/project/');
      if (isProject || needsLogin) {
        return { url: location.href, needsLogin, workspaceReady, archiveWorkspace, projectPath: isProject ? location.pathname : null };
      }

      // Scope rename controls to the card for the exact project that was just created.
      const targetLink = targetPath && links.find(link => new URL(link.href).pathname === targetPath);
      let targetCard = targetLink || null;
      for (let i = 0; targetCard?.parentElement && i < 4; i++) {
        const parent = targetCard.parentElement;
        if (Array.from(parent.querySelectorAll('a[href*="/project/"]')).some(link => new URL(link.href).pathname !== targetPath)) break;
        targetCard = parent;
        if (buttons(targetCard).some(button => /edit project|rename project|编辑项目|重新命名|重命名|^edit$/i.test(label(button)))) break;
      }
      const archiveTitle = Array.from(document.querySelectorAll('.project-title-text, h2, h3, span'))
        .find(element => element.children.length === 0 && hasTargetTitle(element) && rect(element));
      let archiveLink = links.find(link => hasTargetTitle(titleOf(link)) || hasTargetTitle(link)) ||
        archiveTitle?.closest('a[href*="/project/"]');
      for (let parent = archiveTitle?.parentElement, i = 0; !archiveLink && parent && i < 4; parent = parent.parentElement, i++) {
        const nearbyLinks = parent.querySelectorAll('a[href*="/project/"]');
        if (nearbyLinks.length === 1) archiveLink = nearbyLinks[0];
        if (nearbyLinks.length > 1) break;
      }
      const newProject = buttons(document).find(button => /\\b(?:new project|create project)\\b|新建项目|创建项目|新增项目|新增專案|建立專案/i.test(label(button)) && enabled(button));
      const renameButton = targetCard && buttons(targetCard).find(button =>
        /edit project|rename project|编辑项目|重新命名|重命名|^edit$/i.test(label(button)) && enabled(button));
      const moreButton = targetCard && buttons(targetCard).find(button =>
        /more_vert|more options|more actions|更多|菜单|選項|选项/i.test(label(button)) && enabled(button));
      const menuRenameItem = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).find(el =>
        /edit project|rename|编辑项目|重新命名|重命名/i.test(label(el)) && enabled(el));
      const dialogs = Array.from(document.querySelectorAll('dialog[open], [role="dialog"]')).filter(rect);
      const renameScope = targetCard && (dialogs.at(-1) || targetCard);
      const renameInput = renameScope && Array.from(renameScope.querySelectorAll('input:not([type]), input[type="text"]'))
        .find(input => !input.readOnly && enabled(input));
      if (renameInput && ${focusRename}) {
        renameInput.focus();
        renameInput.select();
      }
      const saveRename = renameScope && buttons(renameScope).find(button =>
        /\\b(?:check|done|save)\\b|保存|完成|确认|確定/i.test(label(button)) && enabled(button));
      const busy = document.readyState !== 'complete' || Array.from(document.querySelectorAll(
        'main [aria-busy="true"], main [role="progressbar"], main mat-spinner'
      )).some(rect);
      const entry = targetLink || archiveLink || archiveTitle;
      const action = renameInput || renameButton || menuRenameItem || moreButton || (targetPath ? entry : (entry || newProject));
      if (action) action.scrollIntoView({ block: 'nearest' });
      return {
        url: location.href,
        busy,
        archiveEntry: !targetPath && rect(archiveLink || archiveTitle),
        archiveHref: archiveLink?.href,
        targetHref: targetLink?.href,
        targetCardRect: rect(targetCard),
        targetIsArchive: targetCard && (hasTargetTitle(titleOf(targetCard)) ||
          Array.from(targetCard.querySelectorAll('.project-title-text, h2, h3, span')).some(hasTargetTitle)),
        newProject: rect(newProject),
        renameButton: rect(renameButton),
        moreButton: rect(moreButton),
        menuRenameItem: rect(menuRenameItem),
        renameInput: rect(renameInput),
        saveRename: rect(saveRename)
      };
    })()`,
    returnByValue: true
  });
  return response.result?.value;
}

async function waitForFlowProject(
  Runtime: any,
  checkCancel: () => void,
  condition: (state: any) => boolean,
  error: string,
  projectPath?: string,
  attempts = 90,
  projectName = 'Archive'
) {
  for (let i = 0; i < attempts; i++) {
    checkCancel();
    let state: any = null;
    try {
      state = await readFlowProjects(Runtime, projectPath, false, projectName);
    } catch {
      // 页面跳转或资源加载过程中可能短暂销毁执行上下文，等待下一轮继续检测
      state = null;
    }
    if (state?.needsLogin) throw new Error('请先在 Flow 浏览器中登录 Google 账号');
    if (state?.url && isFlowPage(state.url) && condition(state)) return state;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(error);
}

async function selectAllAndReplaceInputText(Input: any, text: string): Promise<void> {
  const isMac = os.platform() === 'darwin';
  const selectModifier = isMac ? 4 : 2;
  await Input.dispatchKeyEvent({ type: 'keyDown', key: 'a', code: 'KeyA', modifiers: selectModifier, windowsVirtualKeyCode: 65 });
  await Input.dispatchKeyEvent({ type: 'keyUp', key: 'a', code: 'KeyA', modifiers: selectModifier, windowsVirtualKeyCode: 65 });
  await new Promise(r => setTimeout(r, 80));
  await Input.dispatchKeyEvent({ type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await new Promise(r => setTimeout(r, 80));
  await Input.insertText({ text });
  await new Promise(r => setTimeout(r, 120));
}

/**
 * 直接在当前 Flow 项目页顶部栏原地修改项目名称（无需退回首页再找卡片，速度更快且更稳）
 */
async function tryRenameCurrentFlowProjectInEditor(
  Runtime: any,
  Input: any,
  targetName: string,
  checkCancel: () => void
): Promise<boolean> {
  try {
    checkCancel();
    const probeTitleControl = async () => {
      const res = await Runtime.evaluate({
        expression: `(() => {
          const targetName = ${JSON.stringify(targetName)};
          const escaped = targetName.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
          const rect = el => {
            if (!el || el.checkVisibility?.({ visibilityProperty: true }) === false) return null;
            const b = el.getBoundingClientRect();
            return b.width > 0 && b.height > 0 ? { x: b.left + b.width / 2, y: b.top + b.height / 2, top: b.top, left: b.left } : null;
          };
          const titleInputs = Array.from(document.querySelectorAll('input.editable-text-input, header input:not([type]), header input[type="text"], [role="banner"] input:not([type]), [role="banner"] input[type="text"], input:not([type]), input[type="text"]'))
            .filter(el => {
              const r = rect(el);
              if (!r || r.top > 120) return false;
              const ph = ((el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
              if (ph.includes('search') || ph.includes('搜索') || ph.includes('prompt')) return false;
              return true;
            });
          const titleInput = titleInputs.find(el => el.matches('input.editable-text-input')) || titleInputs[0] || null;
          if (titleInput) {
            const val = (titleInput.value || '').trim();
            if (val === targetName) return { alreadyMatched: true, currentTitle: val };
            return { alreadyMatched: false, currentTitle: val, inputRect: rect(titleInput), readonly: Boolean(titleInput.readOnly) };
          }
          if (new RegExp('^' + escaped + '(?:$| [|–—-] )').test(document.title || '')) {
            return { alreadyMatched: true, currentTitle: document.title };
          }
          const clickCandidates = Array.from(document.querySelectorAll('.project-title-text, header button, header h1, header h2, header span, [role="banner"] button, [role="banner"] span, button[aria-label*="project" i], button[aria-label*="rename" i], button[aria-label*="edit" i], button[aria-label*="项目"], button[aria-label*="重命名"]'))
            .filter(el => {
              const r = rect(el);
              if (!r || r.top > 110 || r.left > 650) return false;
              if (el.matches('.project-title-text')) return true;
              const aria = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.getAttribute('mattooltip') || '')).toLowerCase();
              if (/edit project|rename project|project name|project title|编辑项目|重命名|项目名称/i.test(aria)) return true;
              const txt = (el.textContent || '').trim();
              if (!txt || txt.length > 60) return false;
              if (/^(flow|home|back|arrow_back|settings|help|search|share|more_vert|menu|add|返回|首页|设置|新建项目)$/i.test(txt)) return false;
              return el.children.length === 0 && (/(?:untitled|未命名|project|\\d{1,2}\\s*[:：]\\s*\\d{2}|\\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\\b|\\d+月\\d+日)/i.test(txt));
            });
          const clickTarget = clickCandidates.find(el => el.matches('.project-title-text')) || clickCandidates[0] || null;
          if (clickTarget) {
            const txt = (clickTarget.textContent || '').trim();
            if (txt === targetName) return { alreadyMatched: true, currentTitle: txt };
            return { alreadyMatched: false, currentTitle: txt, clickToEditRect: rect(clickTarget) };
          }
          return { alreadyMatched: false, notFound: true };
        })()`,
        returnByValue: true
      });
      return res.result?.value || { alreadyMatched: false, notFound: true };
    };

    let info = await probeTitleControl();
    if (info.alreadyMatched) return true;

    if (!info.inputRect && info.clickToEditRect) {
      await click(Input, info.clickToEditRect);
      await new Promise(r => setTimeout(r, 450));
      info = await probeTitleControl();
      if (info.alreadyMatched) return true;
    }

    if (!info.inputRect) {
      return false;
    }

    await click(Input, info.inputRect);
    await new Promise(r => setTimeout(r, 150));
    await Runtime.evaluate({
      expression: `(() => {
        const el = document.querySelector('input.editable-text-input') || document.activeElement;
        if (el && typeof el.focus === 'function') el.focus();
        if (el && typeof el.select === 'function') el.select();
      })()`,
      returnByValue: true
    }).catch(() => {});

    await selectAllAndReplaceInputText(Input, targetName);

    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await Input.dispatchKeyEvent({ type: 'keyDown', ...enter });
    await Input.dispatchKeyEvent({ type: 'keyUp', ...enter });
    await new Promise(r => setTimeout(r, 250));
    await Runtime.evaluate({
      expression: `(() => {
        const el = document.querySelector('input.editable-text-input') || document.activeElement;
        if (el && el.tagName === 'INPUT') {
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.blur();
        }
      })()`,
      returnByValue: true
    }).catch(() => {});

    for (let i = 0; i < 6; i++) {
      checkCancel();
      await new Promise(r => setTimeout(r, 350));
      const check = await probeTitleControl();
      if (check.alreadyMatched) {
        console.log(`[FlowAI-多标签] ✅ 已在项目页原地将项目重命名为 ${targetName}`);
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export async function ensureInArchiveWorkspace(
  Page: any,
  Runtime: any,
  Input: any,
  checkCancel: () => void,
  projectName = 'Archive',
  knownProjectUrl?: string | null,
  options?: {
    projectCreateLock?: AsyncMutex;
    laneWarmupLock?: AsyncMutex;
    alreadyNavigatingUrl?: string | null;
    onBeforeForegroundWait?: () => Promise<void>;
    onAfterForegroundWait?: () => Promise<void>;
    onProjectUrlDiscovered?: (url: string) => void;
    onKnownUrlInvalid?: () => void;
  }
): Promise<string | null> {
  const targetName = (projectName || 'Archive').trim() || 'Archive';
  const expectedKnownPath = (() => {
    if (!knownProjectUrl || !isFlowPage(knownProjectUrl)) return null;
    try {
      const p = new URL(knownProjectUrl).pathname;
      return p.includes('/project/') ? p : null;
    } catch {
      return null;
    }
  })();

  let initial: any = null;
  try {
    initial = await readFlowProjects(Runtime, undefined, false, targetName);
  } catch {
    initial = null;
  }
  if (initial?.needsLogin) throw new Error('请先在 Flow 浏览器中登录 Google 账号');

  // 1. 快速通道：当前标签页已经在本槽位专属项目中且已渲染就绪 -> 直接秒进，零排队、不抢前台、绝不重新导航
  if (initial?.url && isFlowPage(initial.url) && initial.workspaceReady) {
    if (expectedKnownPath && initial.projectPath === expectedKnownPath) {
      if (!initial.archiveWorkspace) {
        await tryRenameCurrentFlowProjectInEditor(Runtime, Input, targetName, checkCancel).catch(() => {});
      }
      return initial.url;
    }
    if (!expectedKnownPath && initial.archiveWorkspace) {
      options?.onProjectUrlDiscovered?.(initial.url);
      return initial.url;
    }
  }

  // 冷启动加载阶段：仅对尚未就绪的标签页按顺序短暂切到前台全速加载（避开 Chrome 后台标签渲染冻结与资源降级），
  // 一旦出现工作区输入框立即放锁交接给下一个并发标签页！
  const runColdLoad = async (): Promise<string | null> => {
    if (options?.onBeforeForegroundWait) {
      await options.onBeforeForegroundWait().catch(() => {});
    }
    try {
      // 切到前台后复查一次当前状态，可能已经完成渲染
      let currentState: any = null;
      try {
        currentState = await readFlowProjects(Runtime, undefined, false, targetName);
      } catch {
        currentState = null;
      }
      if (currentState?.needsLogin) throw new Error('请先在 Flow 浏览器中登录 Google 账号');
      if (currentState?.url && isFlowPage(currentState.url) && currentState.workspaceReady) {
        if (expectedKnownPath && currentState.projectPath === expectedKnownPath) {
          if (!currentState.archiveWorkspace) {
            await tryRenameCurrentFlowProjectInEditor(Runtime, Input, targetName, checkCancel).catch(() => {});
          }
          return currentState.url;
        }
        if (!expectedKnownPath && currentState.archiveWorkspace) {
          options?.onProjectUrlDiscovered?.(currentState.url);
          return currentState.url;
        }
      }

      // 2. 若已持久化/缓存该槽位专属项目地址，直接进入（绝不打断刚通过 CDP.New 发起的同路径加载）
      if (knownProjectUrl && expectedKnownPath) {
        try {
          const curUrl = String(currentState?.url || '');
          const alreadyOnTargetPath = currentState?.projectPath === expectedKnownPath;
          const alreadyOpeningTarget =
            Boolean(options?.alreadyNavigatingUrl && options.alreadyNavigatingUrl === knownProjectUrl) &&
            (!curUrl || curUrl === 'about:blank' || alreadyOnTargetPath);

          if (!alreadyOnTargetPath && !alreadyOpeningTarget) {
            await Page.navigate({ url: knownProjectUrl });
          } else {
            console.log(`[FlowAI-多标签] ⚡ ${targetName} 已在加载目标项目页，前台全速等待渲染完成（跳过重复刷新）...`);
          }

          const directState = await waitForFlowProject(
            Runtime,
            checkCancel,
            state => state.projectPath === expectedKnownPath && state.workspaceReady,
            `直达 ${targetName} 项目超时`,
            undefined,
            45,
            targetName
          );
          if (directState?.url) {
            if (!directState.archiveWorkspace) {
              await tryRenameCurrentFlowProjectInEditor(Runtime, Input, targetName, checkCancel).catch(() => {});
            }
            return directState.url;
          }
        } catch (directErr: any) {
          if (directErr?.message === 'CANCELLED' || /登录/.test(directErr?.message || '')) throw directErr;
          // 区分“真失效（被 Flow 重定向回首页 / 404 无权访问）”与“纯网络加载慢”，避免误删有效项目缓存导致反复绕首页
          const afterState = await readFlowProjects(Runtime, undefined, false, targetName).catch(() => null);
          const afterUrl = String(afterState?.url || '');
          const redirectedAwayFromProject =
            Boolean(afterUrl && isFlowPage(afterUrl) && afterState?.projectPath !== expectedKnownPath);
          const pageErrorRes = await Runtime.evaluate({
            expression: `(() => {
              const txt = String(document.body?.innerText || '').slice(0, 2000);
              return /not found|404|doesn'?t exist|no access|permission denied|找不到|不存在|无权访问/i.test(txt);
            })()`,
            returnByValue: true
          }).catch(() => ({ result: { value: false } }));
          const confirmedInvalid = redirectedAwayFromProject || Boolean(pageErrorRes?.result?.value);

          if (confirmedInvalid) {
            console.warn(`[FlowAI-多标签] ⚠️ 缓存项目地址 (${targetName}) 已失效或被重定向，清理缓存并回首页重新查找: ${directErr?.message || directErr}`);
            options?.onKnownUrlInvalid?.();
          } else {
            console.warn(`[FlowAI-多标签] ⚠️ ${targetName} 项目页加载较慢（保留缓存 URL 不误删），尝试回首页快速定位: ${directErr?.message || directErr}`);
          }
        }
      }

      const navigateHomeAndScan = async (allowSkipNavigate = false) => {
        const cur = allowSkipNavigate ? await readFlowProjects(Runtime, undefined, false, targetName).catch(() => null) : null;
        const curUrl = String(cur?.url || '');
        const alreadyLoadingHome =
          allowSkipNavigate &&
          Boolean(options?.alreadyNavigatingUrl && options.alreadyNavigatingUrl === FLOW_HOME_URL) &&
          (!curUrl || curUrl === 'about:blank' || (isFlowPage(curUrl) && !cur?.projectPath));
        if (!alreadyLoadingHome) {
          await Page.navigate({ url: FLOW_HOME_URL });
        }
        let readyScans = 0;
        return waitForFlowProject(Runtime, checkCancel, state => {
          if (state.archiveEntry) return true;
          readyScans = state.newProject && !state.busy ? readyScans + 1 : 0;
          return readyScans >= 3;
        }, '未能加载 Flow 项目列表或找到新建项目按钮', undefined, 90, targetName);
      };

      let home = await navigateHomeAndScan(true);
      if (home.archiveEntry) {
        if (home.archiveHref && isFlowPage(home.archiveHref)) await Page.navigate({ url: home.archiveHref });
        else await click(Input, home.archiveEntry);
        const readyState = await waitForFlowProject(Runtime, checkCancel, state => !!state.projectPath && state.workspaceReady,
          `未能加载 ${targetName} 项目编辑器`, undefined, 120, targetName);
        if (readyState?.url) options?.onProjectUrlDiscovered?.(readyState.url);
        return readyState?.url || null;
      }

      // 3. 首次创建固定复用项目（仅此一步使用 projectCreateLock 防多槽位同时点新建，创建后立刻落盘复用，绝不反复新建）
      const createOnce = async (): Promise<string | null> => {
        // 拿到锁后再快速复查一次当前首页，防止刚刚已被其他流程建好
        const recheck = await readFlowProjects(Runtime, undefined, false, targetName).catch(() => null);
        if (recheck?.archiveEntry) {
          if (recheck.archiveHref && isFlowPage(recheck.archiveHref)) await Page.navigate({ url: recheck.archiveHref });
          else await click(Input, recheck.archiveEntry);
          const readyState = await waitForFlowProject(Runtime, checkCancel, state => !!state.projectPath && state.workspaceReady,
            `未能加载 ${targetName} 项目编辑器`, undefined, 120, targetName);
          if (readyState?.url) options?.onProjectUrlDiscovered?.(readyState.url);
          return readyState?.url || null;
        }

        const createBtn = recheck?.newProject || home.newProject;
        if (!createBtn) {
          home = await navigateHomeAndScan(false);
        }
        if (home.archiveEntry) {
          if (home.archiveHref && isFlowPage(home.archiveHref)) await Page.navigate({ url: home.archiveHref });
          else await click(Input, home.archiveEntry);
          const readyState = await waitForFlowProject(Runtime, checkCancel, state => !!state.projectPath && state.workspaceReady,
            `未能加载 ${targetName} 项目编辑器`, undefined, 120, targetName);
          if (readyState?.url) options?.onProjectUrlDiscovered?.(readyState.url);
          return readyState?.url || null;
        }

        console.log(`[FlowAI-多标签] 🆕 首次创建固定复用项目 ${targetName}...`);
        await click(Input, createBtn || home.newProject);
        const created = await waitForFlowProject(Runtime, checkCancel, state => !!state.projectPath && state.workspaceReady,
          `Flow 未打开新建的 ${targetName} 项目`, undefined, 120, targetName);

        const createdUrl: string | null = created?.url && isFlowPage(created.url) ? created.url : null;
        if (createdUrl) {
          // 第一时间落盘记住该槽位专属项目 URL，即使后续改名入口变化也绝不会反复新建项目！
          options?.onProjectUrlDiscovered?.(createdUrl);
        }

        // 优先在项目页顶部栏原地改名（1~2 秒完成，无需离开工作区）
        let renamed = await tryRenameCurrentFlowProjectInEditor(Runtime, Input, targetName, checkCancel);

        // 若项目页内未找到改名框，再回首页卡片尝试一次（兼容悬停按钮和 ⋮ 菜单，绝不因改名失败而丢弃已建项目）
        if (!renamed && created?.projectPath && createdUrl) {
          try {
            await Page.navigate({ url: home.url || FLOW_HOME_URL });
            let card = await waitForFlowProject(Runtime, checkCancel, state => !!state.targetHref,
              `在 Flow 项目列表中未找到新建项目 ${targetName}`, created.projectPath, 25, targetName);

            if (!card.targetIsArchive) {
              if (!card.renameButton && !card.renameInput && card.targetCardRect) {
                await moveTo(Input, card.targetCardRect);
                await new Promise(r => setTimeout(r, 450));
                card = await readFlowProjects(Runtime, created.projectPath, false, targetName) || card;
              }
              if (!card.renameButton && !card.renameInput && card.moreButton) {
                await click(Input, card.moreButton);
                await new Promise(r => setTimeout(r, 450));
                card = await readFlowProjects(Runtime, created.projectPath, false, targetName) || card;
                if (card.menuRenameItem) {
                  await click(Input, card.menuRenameItem);
                  await new Promise(r => setTimeout(r, 450));
                }
              } else if (card.renameButton && !card.renameInput) {
                await click(Input, card.renameButton);
                await new Promise(r => setTimeout(r, 450));
              }

              const field = await waitForFlowProject(Runtime, checkCancel, state => !!state.renameInput,
                'Flow 未打开项目名称输入框', created.projectPath, 10, targetName).catch(() => null);
              if (field?.renameInput) {
                await click(Input, field.renameInput);
                await readFlowProjects(Runtime, created.projectPath, true, targetName).catch(() => {});
                await selectAllAndReplaceInputText(Input, targetName);
                const editing = await readFlowProjects(Runtime, created.projectPath, false, targetName).catch(() => null);
                if (editing?.saveRename) {
                  await click(Input, editing.saveRename);
                } else {
                  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
                  await Input.dispatchKeyEvent({ type: 'keyDown', ...enter });
                  await Input.dispatchKeyEvent({ type: 'keyUp', ...enter });
                }
                const confirmed = await waitForFlowProject(Runtime, checkCancel, state => !!state.targetHref && state.targetIsArchive && !state.renameInput,
                  `Flow 未确认 ${targetName} 项目名称`, created.projectPath, 12, targetName).catch(() => null);
                if (confirmed) {
                  renamed = true;
                  console.log(`[FlowAI-多标签] ✅ 已在首页卡片将项目重命名为 ${targetName}`);
                }
              }
            } else {
              renamed = true;
            }
          } catch (renameErr: any) {
            if (renameErr?.message === 'CANCELLED' || /登录/.test(renameErr?.message || '')) throw renameErr;
            console.warn(`[FlowAI-多标签] ⚠️ 首页改名 ${targetName} 未确认，但已锁定该槽位专属项目 URL 并直接进入执行: ${renameErr?.message || renameErr}`);
          }

          // 无论首页改名是否确认，直接进入该新建的专属项目继续执行（彻底杜绝无限新建项目）
          await Page.navigate({ url: createdUrl });
          const readyAgain = await waitForFlowProject(Runtime, checkCancel, state => !!state.projectPath && state.workspaceReady,
            `未能重新加载 ${targetName} 项目编辑器`, undefined, 90, targetName);
          return readyAgain?.url || createdUrl;
        }

        return createdUrl;
      };

      if (options?.projectCreateLock) {
        return await options.projectCreateLock.runExclusive(createOnce, checkCancel);
      }
      return await createOnce();
    } finally {
      if (options?.onAfterForegroundWait) {
        await options.onAfterForegroundWait().catch(() => {});
      }
    }
  };

  if (options?.laneWarmupLock) {
    return options.laneWarmupLock.runExclusive(runColdLoad, checkCancel);
  }
  return runColdLoad();
}

/**
 * 打开设置浮层并配置：视频模式(videocam)、素材模式(chrome_extension)、宽高比(16:9/9:16)、分辨率(360p/720p)、时长(3~15秒)、单次数量(x1)
 */
async function configureFlowVideoSettings(
  Runtime: any,
  Input: any,
  options: { aspectRatio: '16:9' | '9:16'; resolution: '360p' | '720p'; duration: number },
  checkCancel: () => void
) {
  checkCancel();
  await closeOverlayIfPresent(Runtime, Input);

  // 1. 点击底部 .settings-trigger-button 打开设置菜单
  const triggerRes = await Runtime.evaluate({
    expression: `(() => {
      const btn = document.querySelector('.settings-trigger-button');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
    })()`,
    returnByValue: true
  });

  if (!triggerRes.result?.value) {
    throw new Error('找不到 Flow 参数设置触发按钮 (.settings-trigger-button)');
  }

  await click(Input, triggerRes.result.value);
  await new Promise(r => setTimeout(r, randomInt(450, 750)));
  for (let waitOverlay = 0; waitOverlay < 10; waitOverlay++) {
    const readyRes = await Runtime.evaluate({
      expression: `document.querySelectorAll('.cdk-overlay-container mat-button-toggle').length`,
      returnByValue: true
    });
    if (Number(readyRes.result?.value) > 0) break;
    await new Promise(r => setTimeout(r, 250));
  }

  // 辅助函数：查找并点击未选中的 mat-button-toggle（使用语言无关的图标或固定数值匹配）
  const selectToggleByKeyword = async (keyword: string, fallbackKeyword?: string) => {
    checkCancel();
    const toggleRes = await Runtime.evaluate({
      expression: `(() => {
        const toggles = Array.from(document.querySelectorAll('.cdk-overlay-container mat-button-toggle'));
        const target = toggles.find(t => {
          const txt = (t.innerText || '').trim();
          const aria = (t.getAttribute('aria-label') || t.querySelector('button')?.getAttribute('aria-label') || '').trim();
          const combined = (txt + ' ' + aria).toLowerCase();
          const k1 = ${JSON.stringify(keyword)}.toLowerCase();
          const k2 = ${JSON.stringify(fallbackKeyword || '')}.toLowerCase();
          return (k1 && combined.includes(k1)) || (k2 && combined.includes(k2));
        });
        if (!target) return { found: false };
        const isChecked = target.classList.contains('mat-button-toggle-checked') ||
          target.querySelector('button')?.getAttribute('aria-checked') === 'true' ||
          target.querySelector('button')?.getAttribute('aria-pressed') === 'true';
        if (isChecked) return { found: true, alreadyChecked: true };
        const btn = target.querySelector('button[role="radio"], button') || target;
        const r = btn.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return { found: false };
        return {
          found: true,
          alreadyChecked: false,
          rect: { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }
        };
      })()`,
      returnByValue: true
    });

    const info = toggleRes.result?.value;
    if (info?.found && !info.alreadyChecked && info.rect) {
      await click(Input, info.rect);
      await new Promise(r => setTimeout(r, randomInt(550, 950)));
    }
    return Boolean(info?.found);
  };

  // 2. 切换至「视频」模式 (图标名固定为 videocam，同时兼容中英文文案，确保从生图模式切回视频模式稳定生效)
  let videoSwitched = await selectToggleByKeyword('videocam', '视频');
  if (!videoSwitched) videoSwitched = await selectToggleByKeyword('video', '影片');

  // 3. 切换视频类型为「素材 / Ingredients」(图标名固定为 chrome_extension)
  await selectToggleByKeyword('chrome_extension', 'Ingredients');

  // 4. 切换宽高比 (16:9 -> crop_16_9, 9:16 -> crop_9_16)
  if (options.aspectRatio === '9:16') {
    await selectToggleByKeyword('crop_9_16', '9:16');
  } else {
    await selectToggleByKeyword('crop_16_9', '16:9');
  }

  // 5. 切换分辨率 (360p / 720p)
  if (options.resolution === '360p') {
    await selectToggleByKeyword('360p');
  } else {
    await selectToggleByKeyword('720p');
  }

  // 6. 设置时长滑块 (3 ~ 15 秒，对应 min=0 ~ max=12)
  const targetDuration = Math.max(3, Math.min(15, Math.round(Number(options.duration) || 5)));
  const sliderTrackRes = await Runtime.evaluate({
    expression: `(() => {
      const slider = document.querySelector('.cdk-overlay-container mat-slider.duration-slider');
      if (!slider) return null;
      const track = slider.querySelector('.mdc-slider__track') || slider;
      const input = slider.querySelector('input.mdc-slider__input');
      const r = track.getBoundingClientRect();
      return {
        left: r.left,
        width: r.width,
        y: r.top + r.height / 2,
        currentVal: input ? Number(input.value) : -1
      };
    })()`,
    returnByValue: true
  });

  const trackInfo = sliderTrackRes.result?.value;
  if (trackInfo && trackInfo.width > 0) {
    const desiredSliderVal = targetDuration - 3; // 3s -> 0, 15s -> 12
    if (trackInfo.currentVal !== desiredSliderVal) {
      const ratio = Math.max(0, Math.min(1, desiredSliderVal / 12));
      const targetX = Math.round(trackInfo.left + trackInfo.width * ratio);
      const targetY = Math.round(trackInfo.y);
      await click(Input, { x: targetX, y: targetY, width: 8, height: 8 });
      await new Promise(r => setTimeout(r, randomInt(450, 750)));
    }
  }

  // 7. 设置输出数量为 x1（单次循环生成 1 条视频，便于精准计数和下载）
  await selectToggleByKeyword('x1');

  // 8. 关闭设置浮层
  await closeOverlayIfPresent(Runtime, Input);
}

/**
 * 打开设置浮层并配置 Flow 生图参数：
 * 图片模式(image)、宽高比(16:9 / 4:3 / 1:1 / 3:4 / 9:16)、思考等级(低/中/高)、单次输出数量(x1~x4)
 * 注意：生图模型固定保留 Flow 默认值（Nano Banana 2.1），绝不修改模型下拉框。
 */
async function configureFlowImageSettings(
  Runtime: any,
  Input: any,
  options: { aspectRatio: FlowImageAspectRatio; thinkingLevel: FlowImageThinkingLevel; outputCount: number },
  checkCancel: () => void
) {
  checkCancel();
  await closeOverlayIfPresent(Runtime, Input);

  const triggerRes = await Runtime.evaluate({
    expression: `(() => {
      const btn = document.querySelector('.settings-trigger-button');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
    })()`,
    returnByValue: true
  });

  if (!triggerRes.result?.value) {
    throw new Error('找不到 Flow 参数设置触发按钮 (.settings-trigger-button)');
  }

  await click(Input, triggerRes.result.value);
  await new Promise(r => setTimeout(r, randomInt(450, 750)));
  for (let waitOverlay = 0; waitOverlay < 10; waitOverlay++) {
    const readyRes = await Runtime.evaluate({
      expression: `document.querySelectorAll('.cdk-overlay-container mat-button-toggle').length`,
      returnByValue: true
    });
    if (Number(readyRes.result?.value) > 0) break;
    await new Promise(r => setTimeout(r, 250));
  }

  const selectToggleByPredicate = async (predicateJs: string) => {
    checkCancel();
    const toggleRes = await Runtime.evaluate({
      expression: `(() => {
        const toggles = Array.from(document.querySelectorAll('.cdk-overlay-container mat-button-toggle'));
        const matcher = (${predicateJs});
        const target = toggles.find(t => {
          const rawTxt = (t.innerText || '').replace(/\\s+/g, ' ').trim();
          const aria = (t.getAttribute('aria-label') || t.querySelector('button')?.getAttribute('aria-label') || '').trim();
          const iconTxt = Array.from(t.querySelectorAll('mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded, .material-icons, .material-icons-outlined'))
            .map(el => (el.textContent || '').trim()).join(' ');
          return matcher(rawTxt, aria, iconTxt, t);
        });
        if (!target) return { found: false };
        const isChecked = target.classList.contains('mat-button-toggle-checked') ||
          target.querySelector('button')?.getAttribute('aria-checked') === 'true' ||
          target.querySelector('button')?.getAttribute('aria-pressed') === 'true';
        if (isChecked) return { found: true, alreadyChecked: true };
        const btn = target.querySelector('button[role="radio"], button') || target;
        const r = btn.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return { found: false };
        return {
          found: true,
          alreadyChecked: false,
          rect: { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }
        };
      })()`,
      returnByValue: true
    });

    const info = toggleRes.result?.value;
    if (info?.found && !info.alreadyChecked && info.rect) {
      await click(Input, info.rect);
      await new Promise(r => setTimeout(r, randomInt(550, 850)));
    }
    return Boolean(info?.found);
  };

  // 1. 切换至「图片」模式：支持中英文/多语言文案、图标名，以及基于 videocam 同组双按钮的结构兜底，并在点击后严格校验切换结果
  const inspectAndClickImageMode = async () => {
    checkCancel();
    const res = await Runtime.evaluate({
      expression: `(() => {
        const toggles = Array.from(document.querySelectorAll('.cdk-overlay-container mat-button-toggle'));
        const getInfo = (t) => {
          const rawTxt = (t.innerText || '').replace(/\\s+/g, ' ').trim();
          const aria = (t.getAttribute('aria-label') || t.querySelector('button')?.getAttribute('aria-label') || '').trim();
          const iconTxt = Array.from(t.querySelectorAll('mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded, .material-icons, .material-icons-outlined'))
            .map(el => (el.textContent || '').trim()).join(' ');
          const combined = (rawTxt + ' ' + aria + ' ' + iconTxt).toLowerCase();
          const isChecked = t.classList.contains('mat-button-toggle-checked') ||
            t.querySelector('button')?.getAttribute('aria-checked') === 'true' ||
            t.querySelector('button')?.getAttribute('aria-pressed') === 'true';
          return { rawTxt, aria, iconTxt, combined, isChecked };
        };
        const isVideoToggle = (info) =>
          info.combined.includes('videocam') ||
          info.combined.includes('视频') ||
          info.combined.includes('影片') ||
          /\\bvideos?\\b/.test(info.combined);

        let target = toggles.find(t => {
          const info = getInfo(t);
          if (isVideoToggle(info)) return false;
          return /(?:^|\\s)(?:图片|圖片|图像|圖像|相片|images?|photos?|pictures?)(?:$|\\s)/i.test(info.combined) ||
            /(?:image|photo|panorama)/i.test(info.iconTxt) ||
            info.rawTxt.includes('图片') || info.rawTxt.includes('圖片');
        });

        // 语言无关结构兜底：找到包含 videocam/Video/视频 的 2 按钮切换组，另一个按钮必然是图片模式
        if (!target) {
          const videoToggle = toggles.find(t => isVideoToggle(getInfo(t)));
          const group = videoToggle?.closest('mat-button-toggle-group');
          if (group) {
            const siblings = Array.from(group.querySelectorAll('mat-button-toggle'));
            if (siblings.length === 2) {
              target = siblings.find(s => s !== videoToggle) || undefined;
            }
          }
        }

        if (!target) return { found: false, checked: false, hasDurationSlider: !!document.querySelector('.cdk-overlay-container mat-slider.duration-slider') };
        const info = getInfo(target);
        const btn = target.querySelector('button[role="radio"], button') || target;
        const r = btn.getBoundingClientRect();
        return {
          found: true,
          checked: info.isChecked,
          label: info.rawTxt || info.aria || info.iconTxt,
          hasDurationSlider: !!document.querySelector('.cdk-overlay-container mat-slider.duration-slider'),
          rect: r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height } : null
        };
      })()`,
      returnByValue: true
    });
    return res.result?.value as {
      found: boolean;
      checked: boolean;
      label?: string;
      hasDurationSlider?: boolean;
      rect?: { x: number; y: number; width: number; height: number } | null;
    } | null;
  };

  let imageModeConfirmed = false;
  for (let modeAttempt = 0; modeAttempt < 3; modeAttempt++) {
    const modeState = await inspectAndClickImageMode();
    if (modeState?.found && modeState.checked && !modeState.hasDurationSlider) {
      imageModeConfirmed = true;
      break;
    }
    if (modeState?.found && modeState.rect) {
      await click(Input, modeState.rect);
      await new Promise(r => setTimeout(r, randomInt(600, 950)));
      const afterState = await inspectAndClickImageMode();
      if (afterState?.found && afterState.checked && !afterState.hasDurationSlider) {
        imageModeConfirmed = true;
        break;
      }
    } else {
      await new Promise(r => setTimeout(r, 400));
    }
  }
  if (!imageModeConfirmed) {
    await closeOverlayIfPresent(Runtime, Input);
    throw new Error('未能将 Flow 切换至「图片」模式，已中止本次提交以避免误生成视频');
  }

  // 2. 选择宽高比 (16:9 / 4:3 / 1:1 / 3:4 / 9:16)
  // 优先精确匹配比例文本（避免 16:9 与 4:3 共用 crop_landscape 图标时误点 16:9），未命中时再按图标名兜底
  const ratio = getFlowImageAspectRatio(options.aspectRatio);
  const ratioExactMatched = await selectToggleByPredicate(`(txt, aria) => {
    const target = ${JSON.stringify(ratio)};
    const clean = (txt + ' ' + aria).replace(/\\s+/g, ' ').trim();
    return new RegExp('(^|[^0-9])' + target.replace(':', '\\\\s*[:：]\\\\s*') + '($|[^0-9])').test(clean);
  }`);
  if (!ratioExactMatched) {
    const ratioIconMap: Record<FlowImageAspectRatio, string[]> = {
      '16:9': ['crop_16_9'],
      '4:3': ['crop_4_3', 'crop_3_2', 'crop_landscape'],
      '1:1': ['crop_square'],
      '3:4': ['crop_3_4', 'crop_5_4', 'crop_portrait'],
      '9:16': ['crop_9_16'],
    };
    const ratioTokens = ratioIconMap[ratio];
    await selectToggleByPredicate(`(txt, aria, icon) => {
      const tokens = ${JSON.stringify(ratioTokens)};
      const combined = (txt + ' ' + aria + ' ' + icon).toLowerCase();
      return tokens.some(tok => combined.includes(tok.toLowerCase()));
    }`);
  }

  // 3. 模型固定不修改（保留 Flow 默认模型 Nano Banana 2.1）

  // 4. 选择思考等级 (低 / 中 / 高 / Low / Medium / High)
  const level = getFlowImageThinkingLevel(options.thinkingLevel);
  const levelAliases: Record<FlowImageThinkingLevel, string[]> = {
    low: ['低', 'low'],
    medium: ['中', 'medium', 'med'],
    high: ['高', 'high'],
  };
  const targetLevels = levelAliases[level];
  await selectToggleByPredicate(`(txt, aria) => {
    const clean = txt.replace(/\\s+/g, ' ').trim().toLowerCase();
    const cleanAria = aria.replace(/\\s+/g, ' ').trim().toLowerCase();
    const aliases = ${JSON.stringify(targetLevels)};
    return aliases.some(a =>
      clean === a ||
      cleanAria === a ||
      new RegExp('(^|\\\\s)' + a + '($|\\\\s)', 'i').test(clean) ||
      new RegExp('(^|\\\\s)' + a + '($|\\\\s)', 'i').test(cleanAria)
    );
  }`);

  // 5. 设置单次输出数量 (x1 / x2 / x3 / x4)
  const outputCount = normalizeFlowImageOutputCount(options.outputCount);
  await selectToggleByPredicate(`(txt, aria) => {
    const clean = (txt + ' ' + aria).replace(/\\s+/g, ' ').trim().toLowerCase();
    const n = ${JSON.stringify(String(outputCount))};
    return new RegExp('(^|\\\\s)(?:[x×]' + n + '|' + n + '[x×])($|\\\\s)', 'i').test(clean);
  }`);

  // 6. 关闭设置浮层
  await closeOverlayIfPresent(Runtime, Input);
}

/**
 * 清理输入框中残留的提示词与素材标签
 */
async function clearPromptBox(Runtime: any, Input: any) {
  await closeOverlayIfPresent(Runtime, Input);

  // 如果存在内置的 .clear-button，优先物理点击清除
  const clearBtnRes = await Runtime.evaluate({
    expression: `(() => {
      const btn = document.querySelector('.base-prompt-box .clear-button');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
    })()`,
    returnByValue: true
  });

  if (clearBtnRes.result?.value) {
    await click(Input, clearBtnRes.result.value);
    await new Promise(r => setTimeout(r, randomInt(450, 750)));
  }

  // 检查 ProseMirror 是否仍有残余文字
  const editorRes = await Runtime.evaluate({
    expression: `(() => {
      const el = document.querySelector('.ProseMirror[role="textbox"]');
      if (!el) return null;
      const text = (el.innerText || '').trim();
      const r = el.getBoundingClientRect();
      return {
        hasText: text.length > 0,
        rect: { x: r.left + Math.min(60, r.width / 3), y: r.top + r.height / 2, width: 40, height: r.height }
      };
    })()`,
    returnByValue: true
  });

  if (editorRes.result?.value?.hasText && editorRes.result.value.rect) {
    await click(Input, editorRes.result.value.rect);
    const isMac = os.platform() === 'darwin';
    await Input.dispatchKeyEvent({
      type: 'keyDown',
      key: 'a',
      code: 'KeyA',
      modifiers: isMac ? 4 : 2,
      windowsVirtualKeyCode: 65
    });
    await Input.dispatchKeyEvent({
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      modifiers: isMac ? 4 : 2,
      windowsVirtualKeyCode: 65
    });
    await new Promise(r => setTimeout(r, 120));
    await Input.dispatchKeyEvent({ type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await new Promise(r => setTimeout(r, 300));
  }
}

/**
 * 上传期间保持 Flow 页面活跃，让后台标签页也能处理粘贴和上传。
 */
export async function uploadReferenceImagesToFlow(
  Emulation: any,
  Runtime: any,
  imageUrls: string[],
  serverUrl: string | undefined,
  checkCancel: () => void,
  worker?: WorkerFlowOptions,
  manageFocus = true
) {
  if (!imageUrls || imageUrls.length === 0) return;
  checkCancel();

  const pageKeptActive = manageFocus
    ? await Emulation.setFocusEmulationEnabled({ enabled: true }).then(
        () => true,
        (error: Error) => {
          console.warn(`[FlowAI] 无法在后台保持 Flow 页面活跃: ${error.message}`);
          return false;
        }
      )
    : false;
  try {
    await pasteFlowReferenceImages(Runtime, imageUrls, serverUrl, checkCancel, worker);
  } finally {
    if (pageKeptActive) {
      await Emulation.setFocusEmulationEnabled({ enabled: false }).catch((error: Error) => {
        console.warn(`[FlowAI] 恢复 Flow 页面焦点状态失败: ${error.message}`);
      });
    }
  }
}

async function pasteFlowReferenceImages(
  Runtime: any,
  imageUrls: string[],
  serverUrl: string | undefined,
  checkCancel: () => void,
  worker?: WorkerFlowOptions
) {
  let expectedChipCount = 0;

  for (const imgUrl of imageUrls) {
    checkCancel();
    const localPath = await resolveReferenceImagePath(imgUrl, serverUrl, worker);
    if (!localPath) {
      console.warn(`[FlowAI] ⚠️ 跳过找不到的参考图: ${imgUrl}`);
      continue;
    }

    const baseName = path.basename(localPath);
    const isTempRefFile =
      (Boolean(worker?.downloadDirectory) &&
        path.resolve(localPath).startsWith(path.resolve(worker!.downloadDirectory) + path.sep) &&
        baseName.startsWith('ref_')) ||
      (path.resolve(localPath).startsWith(path.resolve(os.tmpdir()) + path.sep) &&
        baseName.startsWith('flow_ref_'));
    const ext = path.extname(localPath).toLowerCase();
    let mimeType = 'image/jpeg';
    if (ext === '.png') mimeType = 'image/png';
    else if (ext === '.webp') mimeType = 'image/webp';
    else if (ext === '.gif') mimeType = 'image/gif';

    let base64Data = '';
    try {
      base64Data = fs.readFileSync(localPath, 'base64');
    } finally {
      if (isTempRefFile) {
        await fs.promises.rm(localPath, { force: true }).catch(() => {});
      }
    }
    console.log(`[FlowAI] 📋 正在直接粘贴参考图至提示框: ${baseName}`);

    // 在闭包内直接构造 File 并向 .ProseMirror 派发 paste 事件（不向 window 挂载任何全局变量）
    const pasteRes = await Runtime.evaluate({
      expression: `(async () => {
        try {
          const el = document.querySelector('.ProseMirror[role="textbox"]') || document.querySelector('.base-prompt-box');
          if (!el) return { success: false, reason: '找不到 .ProseMirror 输入框' };
          el.focus({ preventScroll: true });

          const dataUrl = ${JSON.stringify(`data:${mimeType};base64,${base64Data}`)};
          const res = await fetch(dataUrl);
          const blob = await res.blob();
          const file = new File([blob], ${JSON.stringify(baseName)}, { type: ${JSON.stringify(mimeType)} });

          const dt = new DataTransfer();
          dt.items.add(file);

          const pasteEvent = new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt
          });
          if (!pasteEvent.clipboardData || pasteEvent.clipboardData.files.length === 0) {
            Object.defineProperty(pasteEvent, 'clipboardData', { value: dt });
          }

          el.dispatchEvent(pasteEvent);
          return { success: true };
        } catch (err) {
          return { success: false, reason: String(err) };
        }
      })()`,
      awaitPromise: true,
      returnByValue: true
    });

    if (!pasteRes.result?.value?.success) {
      console.warn(`[FlowAI] ⚠️ 粘贴图片失败 (${baseName}): ${pasteRes.result?.value?.reason}`);
      continue;
    }

    expectedChipCount++;

    // 轮询等待当前粘贴的图片上传完成：
    // 判定标准：flow-ingredient-chip 数量达标，且每个 chip 内的 button.chip-container[aria-busy="false"] 且 img.chip-image 已加载完成
    let uploadSuccess = false;
    for (let wait = 0; wait < 45; wait++) {
      checkCancel();
      await new Promise(r => setTimeout(r, 800));

      const checkUploadRes = await Runtime.evaluate({
        expression: `(() => {
          const chips = Array.from(document.querySelectorAll('.base-prompt-box flow-ingredient-chip'));
          if (chips.length < ${expectedChipCount}) {
            return { ready: false, count: chips.length, busyCount: chips.length };
          }
          let busyCount = 0;
          let loadedCount = 0;
          for (const chip of chips) {
            const btn = chip.querySelector('button.chip-container');
            const isBusy = !btn || btn.getAttribute('aria-busy') === 'true' || !!chip.querySelector('flow-soupy-overlay');
            const img = chip.querySelector('img.chip-image');
            const imgLoaded = !!(img && img.getAttribute('src') && img.complete && img.naturalWidth > 0);
            if (isBusy) busyCount++;
            if (!isBusy && imgLoaded) loadedCount++;
          }
          return {
            ready: busyCount === 0 && loadedCount >= ${expectedChipCount},
            count: chips.length,
            busyCount,
            loadedCount
          };
        })()`,
        returnByValue: true
      });

      const status = checkUploadRes.result?.value;
      if (status?.ready) {
        uploadSuccess = true;
        console.log(`[FlowAI] ✅ 参考图粘贴并上传成功: ${baseName} (已就绪素材数: ${status.loadedCount})`);
        break;
      }
    }

    if (!uploadSuccess) {
      throw new Error(`参考图 ${baseName} 粘贴后等待上传超时`);
    }

    await new Promise(r => setTimeout(r, randomInt(400, 800)));
  }
}

/**
 * 批量执行 Flow AI 视频生成任务
 */
class AsyncMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async runExclusive<T>(fn: () => Promise<T>, checkCancel?: () => void): Promise<T> {
    checkCancel?.();
    if (this.locked) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const wake = () => {
          if (settled) return;
          settled = true;
          if (timer) clearInterval(timer);
          resolve();
        };
        const timer = checkCancel
          ? setInterval(() => {
              try {
                checkCancel();
              } catch (err) {
                if (!settled) {
                  settled = true;
                  clearInterval(timer);
                  const idx = this.queue.indexOf(wake);
                  if (idx >= 0) this.queue.splice(idx, 1);
                  reject(err);
                }
              }
            }, 300)
          : null;
        this.queue.push(wake);
      });
    } else {
      this.locked = true;
    }

    try {
      checkCancel?.();
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.locked = false;
    }
  }
}

class DynamicSemaphore {
  private active = 0;
  private waiters: Array<{ getLimit: () => number; wake: () => void }> = [];

  get activeCount() {
    return this.active;
  }

  async acquire(getLimit: () => number, checkCancel?: () => void): Promise<() => void> {
    checkCancel?.();
    if (this.active >= getLimit()) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const wake = () => {
          if (settled) return;
          settled = true;
          if (timer) clearInterval(timer);
          resolve();
        };
        const timer = checkCancel
          ? setInterval(() => {
              try {
                checkCancel();
              } catch (err) {
                if (!settled) {
                  settled = true;
                  clearInterval(timer);
                  const idx = this.waiters.findIndex(w => w.wake === wake);
                  if (idx >= 0) this.waiters.splice(idx, 1);
                  reject(err);
                }
              }
            }, 300)
          : null;
        this.waiters.push({ getLimit, wake });
      });
    } else {
      this.active++;
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.pump();
    };

    try {
      checkCancel?.();
      return release;
    } catch (err) {
      release();
      throw err;
    }
  }

  private pump() {
    for (let i = 0; i < this.waiters.length; ) {
      if (this.active < this.waiters[i].getLimit()) {
        const [waiter] = this.waiters.splice(i, 1);
        this.active++;
        waiter.wake();
      } else {
        i++;
      }
    }
  }
}

interface FlowMultiCardRegistryHandle {
  ping: () => Promise<boolean>;
  beginSubmission: (slotId: string, mode?: FlowMediaType, expectedCount?: number) => Promise<{ beforeCount: number }>;
  claimNewCard: (
    slotId: string,
    apiTokens?: string[],
    mode?: FlowMediaType,
    expectedCount?: number,
    allowPartial?: boolean
  ) => Promise<{ claimed: boolean; claimedCount?: number; immediateFailure?: string | null; toastError?: string | null }>;
  cancelSubmission: (slotId: string) => Promise<void>;
  attachApiTokens: (slotId: string, tokens: string[]) => Promise<void>;
  inspectSlot: (slotId: string) => Promise<{ status: 'ready' | 'waiting' | 'failed'; failure?: string }>;
  scrollProjectGridToTop: () => Promise<{ scrolledCount: number }>;
  locateSlot: (slotId: string) => Promise<{ status: 'ready' | 'waiting' | 'failed'; tileRect?: RectBox; moved?: boolean; occluded?: boolean; failure?: string }>;
  getSlotMediaInfo: (slotId: string) => Promise<{ status: 'ready' | 'waiting' | 'failed'; videoUrls?: string[]; tileRect?: RectBox; moved?: boolean; failure?: string }>;
  getSlotImageCardsInfo: (slotId: string) => Promise<{
    status: 'ready' | 'waiting' | 'failed';
    cards: Array<{ index: number; ready: boolean; failure?: string; imageUrls: string[]; tileRect?: RectBox }>;
    failure?: string;
  }>;
  locateSlotImageCard: (slotId: string, cardIndex: number) => Promise<{ status: 'ready' | 'waiting' | 'failed'; tileRect?: RectBox; moved?: boolean; occluded?: boolean; failure?: string }>;
  revealSlotHotbar: (slotId: string, cardIndex?: number) => Promise<boolean>;
  getSlotMenuRect: (slotId: string) => Promise<RectBox | null>;
  openSlotMenu: (slotId: string) => Promise<boolean>;
  getSlotImageCardMenuRect: (slotId: string, cardIndex: number) => Promise<RectBox | null>;
  openSlotImageCardMenu: (slotId: string, cardIndex: number) => Promise<boolean>;
  listAllVideoUrls: () => Promise<string[]>;
  listAllImageUrls: () => Promise<string[]>;
  getSlotOwnershipSignature: (slotId: string) => Promise<{ ownKeys: string[]; otherKeys: string[] }>;
  snapshotDownloadPopups: () => Promise<string[]>;
  inspectDownloadPopup: (baselineSignatures?: string[]) => Promise<{
    appeared: boolean;
    active: boolean;
    failed: boolean;
    completedHint: boolean;
    text: string | null;
    progressPercent: number | null;
  }>;
  readToast: () => Promise<string | null>;
  releaseSlot: (slotId: string) => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * 同项目多任务卡片追踪注册表（挂在 CDP 远程对象上，不污染页面全局变量）
 * 每次点击生成前锁定快照，点击后立刻将新冒出的占位卡片与 slotId 一对一绑定，
 * 并通过 MutationObserver + mediaKey + API Token 在 DOM 替换/虚拟滚动/失败消失时维持精准归属。
 */
async function createFlowMultiCardRegistry(Runtime: any): Promise<FlowMultiCardRegistryHandle> {
  const handle = await Runtime.evaluate({
    expression: `(() => {
      const gridEntries = 'flow-grid-tile-container';
      const cardSelector = () => (document.querySelector(gridEntries) || !document.querySelector('flow-tile-container'))
        ? gridEntries : 'flow-tile-container';
      const cards = () => Array.from(document.querySelectorAll(cardSelector()));
      const videoTile = card => card.querySelector('flow-video-tile');
      const imageTile = card => card.querySelector('flow-image-tile');
      const mediaKeys = card => Array.from(card.querySelectorAll('video[src], video source[src], img.thumbnail[src], flow-image-tile img[src], img[src]'))
        .flatMap(item => {
          try {
            const src = item.getAttribute('src');
            if (!src || src.startsWith('data:')) return [];
            const url = new URL(src, location.href);
            if (url.protocol !== 'https:' && url.protocol !== 'http:') return [];
            const p = url.hostname === 'flow.google.com' && url.pathname.startsWith('/api/')
              ? url.pathname.split('=')[0] : url.pathname;
            return [url.origin + p];
          } catch { return []; }
        });
      const menuOf = card => videoTile(card)?.querySelector('flow-video-hotbar button.mat-mdc-menu-trigger');
      const imageMenuOf = card => {
        const scope = imageTile(card) || card;
        return scope.querySelector('flow-image-hotbar button.mat-mdc-menu-trigger, flow-video-hotbar button.mat-mdc-menu-trigger, button.mat-mdc-menu-trigger, button[aria-haspopup="menu"]');
      };
      const failureOf = card => {
        const errorTile = card.querySelector('flow-error-tile');
        const title = errorTile?.querySelector('.error-title');
        if (!title || title.checkVisibility?.({ visibilityProperty: true }) === false) return undefined;
        const detail = errorTile.querySelector('.error-message-text') || errorTile.querySelector('.error-subtitle');
        return (detail?.textContent || title.textContent || '失败').replace(/\\s+/g, ' ').trim() || '失败';
      };
      const isGenerating = card => !!card.querySelector(
        'flow-generating-tile, flow-pending-tile, flow-generation-placeholder, flow-video-placeholder, flow-image-placeholder, .generation-progress, [aria-busy="true"], [role="progressbar"][aria-valuenow]'
      ) || /^(?:正在生成|生成中|排队中|generating(?: video| image)?|rendering(?: video)?|queued)[\\s.…0-9%]*$/i.test(card.getAttribute('aria-label') || '');
      const isEmptyVideoPlaceholder = card => !card.querySelector('flow-image-tile, [src]') &&
        (videoTile(card) && !menuOf(card) || card.firstElementChild?.matches('flow-tile-container') && !videoTile(card));
      const isEmptyImagePlaceholder = card => !videoTile(card) && !card.querySelector('video[src]') && (
        isGenerating(card) ||
        (!!imageTile(card) && !Array.from(imageTile(card).querySelectorAll('img[src]')).some(img => img.complete && img.naturalWidth > 64)) ||
        (!card.querySelector('[src]') && !!card.firstElementChild?.matches('flow-tile-container'))
      );
      const ready = card => {
        const tile = videoTile(card);
        if (!tile || !menuOf(card) || isGenerating(card)) return false;
        return Array.from(tile.querySelectorAll('video, img.thumbnail')).some(media => (
          media.matches('video') ? media.readyState >= 2 && media.videoWidth > 0 :
          media.complete && media.naturalWidth > 0
        )) && mediaKeys(tile).length > 0;
      };
      const imageReady = card => {
        if (videoTile(card) || isGenerating(card)) return false;
        const tile = imageTile(card) || card;
        const imgs = Array.from(tile.querySelectorAll('img[src]')).filter(img => {
          const src = img.getAttribute('src') || '';
          return src && !src.startsWith('data:image/svg');
        });
        return imgs.some(img => img.complete && img.naturalWidth >= 64) && mediaKeys(tile).length > 0;
      };
      const isPureImageCard = card => !!imageTile(card) && !videoTile(card);
      const readErrorToast = () => {
        const nodes = Array.from(document.querySelectorAll('mat-snack-bar-container, .mdc-snackbar__label, [role="alert"], .mat-mdc-snack-bar-label'));
        for (const el of nodes) {
          if (el.checkVisibility?.({ visibilityProperty: true }) === false) continue;
          const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (txt && /(?:error|failed|limit|quota|unable|policy|blocked|too many|try again|失败|错误|上限|限制|稍后|无法|违规|排队已满)/i.test(txt)) {
            return txt.slice(0, 200);
          }
        }
        return null;
      };

      const baselineCards = new Set();
      const baselineMedia = new Set();
      const releasedCards = new Set();
      const releasedMedia = new Set();
      const ownedCards = new Set();
      // 纯内存卡片归属映射（零 DOM 属性写入，避免触发 Google Flow「修改页面的浏览器扩展程序」检测）
      const cardToSlotId = new WeakMap();
      const slots = new Map();
      const pendingSnapshots = new Map();
      let nextSeq = 0;

      const isOwnedByActiveSlot = card => {
        if (!card) return false;
        if (ownedCards.has(card)) return true;
        const sid = cardToSlotId.get(card);
        return Boolean(sid && slots.has(sid));
      };

      const isBaseline = card =>
        !isOwnedByActiveSlot(card) && (
          baselineCards.has(card) ||
          mediaKeys(card).some(k => baselineMedia.has(k))
        );

      const isReleased = card =>
        !isOwnedByActiveSlot(card) && (
          releasedCards.has(card) ||
          mediaKeys(card).some(k => releasedMedia.has(k))
        );

      const snapshotBaselineNow = () => {
        for (const c of cards()) {
          baselineCards.add(c);
          for (const key of mediaKeys(c)) baselineMedia.add(key);
        }
        releasedCards.clear();
        releasedMedia.clear();
      };

      snapshotBaselineNow();

      // 注意：Google Flow 采用多列瀑布流（Masonry）布局，DOM 顺序按列排布，
      // 批量图/视频并发时新卡片会落在第 2/3 列（DOM 索引位于第 1 列 baseline 卡片之后），
      // 绝不能用 entries.slice(0, baselineIdx) 截断，必须全量过滤 !isBaseline && !isReleased。
      const getActiveLeadingCards = () =>
        cards().filter(c => !isBaseline(c) && !isReleased(c));

      const getActiveCandidates = (mode = 'video') => {
        const leading = getActiveLeadingCards();
        if (mode === 'image') {
          return leading.filter(c => !videoTile(c));
        }
        return leading.filter(c => !isPureImageCard(c));
      };

      const cardMatchesMode = (card, mode) => mode === 'image' ? !videoTile(card) : !isPureImageCard(card);

      const bindSlotToCard = (slot, card) => {
        if (slot.card && slot.card !== card) {
          ownedCards.delete(slot.card);
          cardToSlotId.delete(slot.card);
        }
        slot.card = card;
        slot.cards = [card];
        slot.detachedAt = 0;
        cardToSlotId.set(card, slot.id);
        ownedCards.add(card);
        for (const k of mediaKeys(card)) slot.mediaKeys.add(k);
      };

      const bindSlotToCards = (slot, cardList) => {
        for (const oldCard of (slot.cards || [])) {
          if (!cardList.includes(oldCard)) {
            ownedCards.delete(oldCard);
            cardToSlotId.delete(oldCard);
          }
        }
        slot.cards = [...cardList];
        slot.card = cardList[0] || null;
        slot.detachedAt = 0;
        cardList.forEach((c) => {
          cardToSlotId.set(c, slot.id);
          ownedCards.add(c);
          for (const k of mediaKeys(c)) slot.mediaKeys.add(k);
        });
      };

      const reconcile = () => {
        const allCandidates = getActiveLeadingCards();
        const candidateSet = new Set(allCandidates);
        const assignedCards = new Set();
        const assignedSlots = new Set();

        // Pass 1: 保留仍然挂载在 DOM 且位于活跃区的有效绑定
        for (const slot of slots.values()) {
          if (slot.mode === 'image') {
            const kept = [];
            for (const c of (slot.cards || [])) {
              if (c && c.isConnected && candidateSet.has(c) && cardMatchesMode(c, 'image') && !assignedCards.has(c)) {
                kept.push(c);
                assignedCards.add(c);
                for (const k of mediaKeys(c)) slot.mediaKeys.add(k);
              }
            }
            if (kept.length < slot.expectedCount) {
              for (const c of allCandidates) {
                if (kept.length >= slot.expectedCount) break;
                if (!assignedCards.has(c) && cardMatchesMode(c, 'image') && cardToSlotId.get(c) === slot.id) {
                  kept.push(c);
                  assignedCards.add(c);
                  for (const k of mediaKeys(c)) slot.mediaKeys.add(k);
                }
              }
            }
            slot.cards = kept;
            slot.card = kept[0] || null;
            if (kept.length >= slot.expectedCount) {
              slot.detachedAt = 0;
              assignedSlots.add(slot);
            }
          } else {
            if (slot.card && slot.card.isConnected && candidateSet.has(slot.card) && cardMatchesMode(slot.card, 'video') && !assignedCards.has(slot.card)) {
              slot.detachedAt = 0;
              slot.cards = [slot.card];
              for (const k of mediaKeys(slot.card)) slot.mediaKeys.add(k);
              assignedCards.add(slot.card);
              assignedSlots.add(slot);
            }
          }
        }

        for (const slot of slots.values()) {
          if (assignedSlots.has(slot) || slot.mode === 'image') continue;
          const byMap = allCandidates.find(c => !assignedCards.has(c) && cardMatchesMode(c, 'video') && cardToSlotId.get(c) === slot.id);
          if (byMap) {
            bindSlotToCard(slot, byMap);
            assignedCards.add(byMap);
            assignedSlots.add(slot);
          }
        }

        // Pass 2: 通过永久 mediaKey 或唯一 apiToken 重新绑定
        const pageUrl = location.href;
        for (const slot of slots.values()) {
          if (assignedSlots.has(slot)) continue;
          const modeCandidates = allCandidates.filter(c => !assignedCards.has(c) && cardMatchesMode(c, slot.mode));
          if (slot.mode === 'image') {
            const matched = [...slot.cards];
            for (const c of modeCandidates) {
              if (matched.length >= slot.expectedCount) break;
              if (mediaKeys(c).some(k => slot.mediaKeys.has(k))) {
                matched.push(c);
                assignedCards.add(c);
              }
            }
            if (matched.length < slot.expectedCount && slot.apiTokens.size > 0) {
              const remaining = modeCandidates.filter(c => !assignedCards.has(c));
              const hays = remaining.map(c => ({ card: c, hay: mediaKeys(c).join(' ') + ' ' + (c.innerHTML || '').slice(0, 6000) }));
              for (const tok of slot.apiTokens) {
                if (matched.length >= slot.expectedCount) break;
                if (!tok || pageUrl.includes(tok)) continue;
                const hits = hays.filter(entry => !assignedCards.has(entry.card) && entry.hay.includes(tok));
                if (hits.length >= 1 && hits.length <= slot.expectedCount - matched.length) {
                  for (const h of hits) {
                    matched.push(h.card);
                    assignedCards.add(h.card);
                  }
                }
              }
            }
            if (matched.length > slot.cards.length) {
              bindSlotToCards(slot, matched);
            }
            if (slot.cards.length >= slot.expectedCount) {
              assignedSlots.add(slot);
            }
            continue;
          }
          const byMedia = modeCandidates.find(c => mediaKeys(c).some(k => slot.mediaKeys.has(k)));
          if (byMedia) {
            bindSlotToCard(slot, byMedia);
            assignedCards.add(byMedia);
            assignedSlots.add(slot);
            continue;
          }
          if (slot.apiTokens.size > 0) {
            const hays = modeCandidates.map(c => ({ card: c, hay: mediaKeys(c).join(' ') + ' ' + (c.innerHTML || '').slice(0, 6000) }));
            let uniqueMatch = null;
            for (const tok of slot.apiTokens) {
              if (!tok || pageUrl.includes(tok)) continue;
              const hits = hays.filter(entry => entry.hay.includes(tok));
              if (hits.length === 1) {
                uniqueMatch = hits[0].card;
                break;
              }
            }
            if (uniqueMatch) {
              bindSlotToCard(slot, uniqueMatch);
              assignedCards.add(uniqueMatch);
              assignedSlots.add(slot);
            }
          }
        }

        // Pass 3: 按模式独立还原因 Angular 瀑布流/网格整体重绘而断连的槽位（视频提交不阻塞生图槽位重绑，反之亦然）
        for (const targetMode of ['video', 'image']) {
          const hasPendingSameMode = Array.from(pendingSnapshots.values()).some(p => p.mode === targetMode);
          if (hasPendingSameMode) continue;

          const unboundSlots = Array.from(slots.values())
            .filter(s => s.mode === targetMode && !assignedSlots.has(s))
            .sort((a, b) => b.seq - a.seq);
          if (unboundSlots.length === 0) continue;

          const isExplicitType = c =>
            targetMode === 'image' ? (isPureImageCard(c) || imageReady(c)) : !!videoTile(c);

          const unassignedTyped = allCandidates.filter(c => !assignedCards.has(c) && cardMatchesMode(c, targetMode) && isExplicitType(c));
          const neededTotal = unboundSlots.reduce((sum, s) => sum + Math.max(0, s.expectedCount - (s.cards?.length || 0)), 0);

          // 3a: 优先绑定明确类型匹配的卡片（即使页面上同时存在另一种模式的占位卡也能精准恢复）
          if (neededTotal > 0 && unassignedTyped.length > 0 && (unassignedTyped.length === neededTotal || unboundSlots.length === 1)) {
            let cursor = 0;
            for (const s of unboundSlots) {
              const need = Math.max(0, s.expectedCount - (s.cards?.length || 0));
              if (need <= 0) continue;
              const take = unassignedTyped.slice(cursor, cursor + need);
              cursor += take.length;
              if (take.length === 0) continue;
              if (targetMode === 'image') {
                bindSlotToCards(s, [...(s.cards || []), ...take]);
              } else if (take[0]) {
                bindSlotToCard(s, take[0]);
              }
              for (const c of take) assignedCards.add(c);
              if ((s.cards?.length || 0) >= s.expectedCount) assignedSlots.add(s);
            }
            continue;
          }

          // 3b: 若全页面无任何正在等待认领的提交，兜底按精确数量匹配未定型占位卡
          if (pendingSnapshots.size === 0) {
            const unassignedCards = allCandidates.filter(c => !assignedCards.has(c) && cardMatchesMode(c, targetMode));
            if (neededTotal > 0 && neededTotal === unassignedCards.length) {
              let cursor = 0;
              for (const s of unboundSlots) {
                const need = Math.max(0, s.expectedCount - (s.cards?.length || 0));
                const take = unassignedCards.slice(cursor, cursor + need);
                cursor += need;
                if (targetMode === 'image') {
                  bindSlotToCards(s, [...(s.cards || []), ...take]);
                } else if (take[0]) {
                  bindSlotToCard(s, take[0]);
                }
                for (const c of take) assignedCards.add(c);
                assignedSlots.add(s);
              }
            }
          }
        }

        ownedCards.clear();
        for (const slot of slots.values()) {
          for (const c of (slot.cards || [])) {
            if (c && c.isConnected && candidateSet.has(c)) {
              ownedCards.add(c);
            }
          }
        }
        return { candidates: allCandidates, candidateSet };
      };

      const findCardInNode = node => {
        if (!node || node.nodeType !== 1) return null;
        const sel = cardSelector();
        if (node.matches?.(sel)) return node;
        return node.querySelector?.(sel) || null;
      };

      const observer = new MutationObserver(records => {
        const batchRemoved = [];
        const batchAdded = [];
        for (const record of records) {
          if (record.type !== 'childList') continue;
          for (const n of Array.from(record.removedNodes)) {
            const c = findCardInNode(n);
            if (c && !batchRemoved.includes(c)) batchRemoved.push(c);
          }
          for (const n of Array.from(record.addedNodes)) {
            const c = findCardInNode(n);
            if (c && c.isConnected && !batchAdded.includes(c)) batchAdded.push(c);
          }
        }
        const usableAdded = batchAdded.filter(c => !isBaseline(c) && !isReleased(c) && !ownedCards.has(c));
        if (batchRemoved.length > 0 && usableAdded.length > 0) {
          const usedAdded = new Set();
          for (const removed of batchRemoved) {
            for (const slot of slots.values()) {
              const idx = (slot.cards || []).indexOf(removed);
              if (idx < 0) continue;
              const replacement = usableAdded.find(c => !usedAdded.has(c) && cardMatchesMode(c, slot.mode));
              if (!replacement) continue;
              usedAdded.add(replacement);
              if (slot.mode === 'image') {
                const nextCards = [...slot.cards];
                nextCards[idx] = replacement;
                bindSlotToCards(slot, nextCards);
              } else {
                bindSlotToCard(slot, replacement);
              }
              break;
            }
          }
        }
        reconcile();
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label', 'aria-busy', 'src'] });

      const collectCardImageUrls = card => {
        const urls = [];
        const seen = new Set();
        const scope = imageTile(card) || card;
        for (const img of Array.from(scope.querySelectorAll('img[src]'))) {
          const raw = img.currentSrc || img.getAttribute('src') || '';
          if (!raw || raw.startsWith('data:image/svg')) continue;
          try {
            const resolved = raw.startsWith('blob:') ? raw : new URL(raw, location.href).href;
            if (!/^(?:https?:|blob:)/i.test(resolved)) continue;
            if (seen.has(resolved)) continue;
            seen.add(resolved);
            urls.push(resolved);
          } catch {}
        }
        return urls;
      };

      const inspectInternal = slotId => {
        const slot = slots.get(slotId);
        if (!slot) return { status: 'failed', failure: '未找到该任务的 Flow 卡片绑定记录' };
        let { candidates, candidateSet } = reconcile();

        if (slot.mode === 'image') {
          let validCards = (slot.cards || []).filter(c => c && c.isConnected && candidateSet.has(c));
          if (validCards.length === 0) {
            // 兜底挽救：检查页面是否有已就绪/明确为生图卡片但尚未被认领的新卡片
            const hasPendingImage = Array.from(pendingSnapshots.values()).some(p => p.mode === 'image');
            if (!hasPendingImage) {
              const rescue = candidates.filter(c => !ownedCards.has(c) && (imageReady(c) || isPureImageCard(c)));
              if (rescue.length > 0) {
                bindSlotToCards(slot, rescue.slice(0, slot.expectedCount));
                ({ candidates, candidateSet } = reconcile());
                validCards = (slot.cards || []).filter(c => c && c.isConnected && candidateSet.has(c));
              }
            }
          }
          if (validCards.length === 0) {
            if (!slot.detachedAt) slot.detachedAt = Date.now();
            if (Date.now() - slot.detachedAt > 40000) {
              return { status: 'failed', failure: '未在页面追踪到 Flow 生图卡片（页面重排或生成被拦截）' };
            }
            return { status: 'waiting', cards: [] };
          }
          slot.detachedAt = 0;
          let readyCount = 0;
          let failedCount = 0;
          let firstFailure = null;
          for (const c of validCards) {
            for (const key of mediaKeys(c)) slot.mediaKeys.add(key);
            const f = failureOf(c);
            if (f) {
              failedCount++;
              if (!firstFailure) firstFailure = f;
            } else if (imageReady(c)) {
              readyCount++;
            }
          }
          if (failedCount === validCards.length) {
            return { status: 'failed', failure: firstFailure || '生图失败', cards: validCards };
          }
          if (readyCount + failedCount >= validCards.length && readyCount > 0) {
            return { status: 'ready', cards: validCards };
          }
          return { status: 'waiting', cards: validCards };
        }

        if (!slot.card || !slot.card.isConnected || !candidateSet.has(slot.card)) {
          const hasPendingVideo = Array.from(pendingSnapshots.values()).some(p => p.mode === 'video');
          if (!hasPendingVideo) {
            const rescue = candidates.find(c => !ownedCards.has(c) && !!videoTile(c));
            if (rescue) {
              bindSlotToCard(slot, rescue);
              ({ candidates, candidateSet } = reconcile());
            }
          }
        }
        if (!slot.card || !slot.card.isConnected || !candidateSet.has(slot.card)) {
          if (!slot.detachedAt) slot.detachedAt = Date.now();
          if (Date.now() - slot.detachedAt > 40000) {
            return { status: 'failed', failure: '未在页面追踪到 Flow 生成卡片（页面重排或生成被拦截）' };
          }
          return { status: 'waiting' };
        }
        slot.detachedAt = 0;
        for (const key of mediaKeys(slot.card)) slot.mediaKeys.add(key);
        const failure = failureOf(slot.card);
        if (failure) return { status: 'failed', failure };
        if (ready(slot.card)) return { status: 'ready', card: slot.card };
        return { status: 'waiting' };
      };

      const getSafeViewportBounds = () => {
        const vh = window.innerHeight || 900;
        let safeTop = 84;
        const header = document.querySelector('header, [role="banner"]');
        if (header) {
          const hr = header.getBoundingClientRect();
          if (hr.height > 20 && hr.bottom > 40 && hr.bottom < 160) {
            safeTop = Math.max(safeTop, Math.ceil(hr.bottom) + 12);
          }
        }
        let safeBottom = Math.max(safeTop + 140, vh - 230);
        const composerSeed = document.querySelector('.base-prompt-box, .ProseMirror[role="textbox"], .settings-trigger-button');
        if (composerSeed) {
          let cur = composerSeed;
          let composerTop = composerSeed.getBoundingClientRect().top;
          for (let i = 0; cur && i < 6; i++, cur = cur.parentElement) {
            const r = cur.getBoundingClientRect();
            if (r.height >= 40 && r.height <= 360 && r.top > vh * 0.45 && r.top < composerTop) {
              composerTop = r.top;
            }
          }
          if (composerTop > safeTop + 140 && composerTop < vh) {
            safeBottom = Math.min(safeBottom, Math.floor(composerTop) - 18);
          }
        }
        return { safeTop, safeBottom };
      };

      const findScrollableAncestor = el => {
        let cur = el?.parentElement || null;
        while (cur && cur !== document.body && cur !== document.documentElement) {
          const style = getComputedStyle(cur);
          const oy = (style.overflowY || '').toLowerCase();
          if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && cur.scrollHeight > cur.clientHeight + 4) {
            return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      };

      const dispatchCardHoverEvents = (card, tile) => {
        const targets = [card, tile].filter(Boolean);
        const ref = tile || card;
        const b = ref.getBoundingClientRect();
        const cx = Math.max(1, Math.min((window.innerWidth || 1280) - 2, Math.round(b.left + b.width / 2)));
        const cy = Math.max(1, Math.min((window.innerHeight || 900) - 2, Math.round(b.top + Math.min(b.height / 2, 80))));
        for (const t of targets) {
          try {
            t.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true, clientX: cx, clientY: cy, pointerType: 'mouse' }));
            t.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: cx, clientY: cy, pointerType: 'mouse' }));
          } catch {}
          try {
            t.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: cx, clientY: cy }));
            t.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: cx, clientY: cy }));
            t.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: cx, clientY: cy }));
          } catch {}
        }
      };

      const ensureCardInSafeViewport = (card, tile) => {
        const target = tile || card;
        if (!target || !target.isConnected) return { rect: null, moved: false, occluded: false };
        const { safeTop, safeBottom } = getSafeViewportBounds();
        const container = findScrollableAncestor(target);
        let moved = false;

        const applyDeltaY = deltaY => {
          if (Math.abs(deltaY) < 4) return;
          if (container) {
            const before = container.scrollTop;
            container.scrollTop = Math.max(0, before + deltaY);
            if (Math.abs(container.scrollTop - before) >= 2) moved = true;
          } else {
            const before = window.scrollY || document.documentElement.scrollTop || 0;
            window.scrollBy({ top: deltaY, behavior: 'instant' });
            const after = window.scrollY || document.documentElement.scrollTop || 0;
            if (Math.abs(after - before) >= 2) moved = true;
          }
        };

        let box = target.getBoundingClientRect();
        if (!box || box.width <= 0 || box.height <= 0) {
          card.scrollIntoView({ block: 'center', behavior: 'instant' });
          moved = true;
          box = target.getBoundingClientRect();
        }
        if (!box || box.width <= 0 || box.height <= 0) {
          return { rect: null, moved, occluded: false };
        }

        // 确保卡片顶部（⋮ 菜单所在位置）严格处于 [safeTop, safeBottom - 60] 的无遮挡区域
        const desiredTop = safeTop + 20;
        if (box.top < safeTop || box.top > safeBottom - 80 || box.bottom > safeBottom + 40) {
          const prevTop = box.top;
          applyDeltaY(box.top - desiredTop);
          box = target.getBoundingClientRect();
          if (Math.abs(box.top - prevTop) < 4 && (box.top < safeTop || box.top > safeBottom - 60)) {
            card.scrollIntoView({ block: 'center', behavior: 'instant' });
            moved = true;
            box = target.getBoundingClientRect();
          }
        }

        // 计算一个保证落在安全可视带内的安全悬停点（避开顶栏和底部输入面板）
        const visibleTop = Math.max(box.top + 8, safeTop + 6);
        const visibleBottom = Math.min(box.bottom - 8, safeBottom - 6);
        const cx = Math.max(8, Math.min((window.innerWidth || 1280) - 8, box.left + box.width / 2));
        let cy = visibleBottom > visibleTop
          ? (visibleTop + visibleBottom) / 2
          : Math.max(safeTop + 12, Math.min(safeBottom - 12, box.top + box.height / 2));

        let hit = document.elementFromPoint(cx, cy);
        let occluded = Boolean(hit && hit !== card && hit !== target && !card.contains(hit));
        if (occluded) {
          // 如果该点被底部悬浮提示词栏或顶栏遮挡，再按方向补滚一段距离
          const midSafe = (safeTop + safeBottom) / 2;
          applyDeltaY(cy >= midSafe ? 160 : -160);
          box = target.getBoundingClientRect();
          const vt2 = Math.max(box.top + 8, safeTop + 6);
          const vb2 = Math.min(box.bottom - 8, safeBottom - 6);
          cy = vb2 > vt2
            ? (vt2 + vb2) / 2
            : Math.max(safeTop + 12, Math.min(safeBottom - 12, box.top + box.height / 2));
          hit = document.elementFromPoint(cx, cy);
          occluded = Boolean(hit && hit !== card && hit !== target && !card.contains(hit));
        }

        const safeHeight = Math.max(20, Math.min(box.height, Math.max(20, visibleBottom - visibleTop)));
        return {
          rect: { x: cx, y: cy, width: Math.min(box.width, 160), height: safeHeight },
          moved,
          occluded
        };
      };

      return {
        ping() { return true; },
        beginSubmission(slotId, mode = 'video', expectedCount = 1) {
          const normalizedMode = mode === 'image' ? 'image' : 'video';
          const count = normalizedMode === 'image' ? Math.max(1, Math.min(4, Number(expectedCount) || 1)) : 1;
          if (slots.size === 0) {
            snapshotBaselineNow();
          } else {
            reconcile();
          }
          const activeBefore = getActiveCandidates(normalizedMode);
          pendingSnapshots.set(slotId, {
            mode: normalizedMode,
            expectedCount: count,
            beforeCount: activeBefore.length,
            beforeCards: new Set(activeBefore)
          });
          return { beforeCount: activeBefore.length };
        },
        claimNewCard(slotId, apiTokens, mode = 'video', expectedCount = 1, allowPartial = false) {
          const snap = pendingSnapshots.get(slotId) || {
            mode: mode === 'image' ? 'image' : 'video',
            expectedCount: mode === 'image' ? Math.max(1, Math.min(4, Number(expectedCount) || 1)) : 1,
            beforeCount: 0,
            beforeCards: new Set()
          };
          const targetMode = snap.mode || (mode === 'image' ? 'image' : 'video');
          const needCount = targetMode === 'image' ? Math.max(1, Math.min(4, Number(snap.expectedCount || expectedCount) || 1)) : 1;
          reconcile();
          const candidates = getActiveCandidates(targetMode);

          if (targetMode === 'image') {
            const eligible = candidates.filter(c =>
              isGenerating(c) || isEmptyImagePlaceholder(c) || !!failureOf(c) || !!imageTile(c) || imageReady(c)
            );
            const unassigned = eligible.filter(c => !ownedCards.has(c) && !isOwnedByActiveSlot(c));
            const freshFirst = unassigned.filter(c => !snap.beforeCards.has(c));
            const rawPool = freshFirst.length > 0 ? freshFirst : unassigned;
            // 优先认领已显式标记为生图卡片的节点，避免与并发视频占位卡混淆
            const pool = [
              ...rawPool.filter(c => isPureImageCard(c) || imageReady(c)),
              ...rawPool.filter(c => !isPureImageCard(c) && !imageReady(c)),
            ];
            const minRequired = allowPartial ? 1 : needCount;

            if (pool.length >= minRequired) {
              const claimedCards = pool.slice(0, needCount);
              const slot = {
                id: slotId,
                mode: 'image',
                expectedCount: claimedCards.length,
                seq: ++nextSeq,
                card: claimedCards[0],
                cards: claimedCards,
                mediaKeys: new Set(),
                apiTokens: new Set(Array.isArray(apiTokens) ? apiTokens : []),
                detachedAt: 0
              };
              bindSlotToCards(slot, claimedCards);
              slots.set(slotId, slot);
              pendingSnapshots.delete(slotId);
              reconcile();
              const allFailures = claimedCards.map(failureOf).filter(Boolean);
              const immediateFailure = allFailures.length === claimedCards.length ? allFailures[0] : null;
              return { claimed: true, claimedCount: claimedCards.length, immediateFailure, toastError: null };
            }
            return { claimed: false, claimedCount: pool.length, immediateFailure: null, toastError: readErrorToast() };
          }

          const eligible = candidates.filter(c =>
            isGenerating(c) || isEmptyVideoPlaceholder(c) || !!failureOf(c) || !!videoTile(c)
          );
          const videoSlotsCount = Array.from(slots.values()).filter(s => s.mode === 'video').length;
          const expectedTotal = Math.max(snap.beforeCount + 1, videoSlotsCount + 1);
          const unassigned = eligible.filter(c => !ownedCards.has(c));

          if (eligible.length >= expectedTotal && unassigned.length >= 1) {
            const freshFirst = unassigned.find(c => !snap.beforeCards.has(c)) || unassigned[0];
            const slot = {
              id: slotId,
              mode: 'video',
              expectedCount: 1,
              seq: ++nextSeq,
              card: freshFirst,
              cards: [freshFirst],
              mediaKeys: new Set(mediaKeys(freshFirst)),
              apiTokens: new Set(Array.isArray(apiTokens) ? apiTokens : []),
              detachedAt: 0
            };
            cardToSlotId.set(freshFirst, slotId);
            ownedCards.add(freshFirst);
            slots.set(slotId, slot);
            pendingSnapshots.delete(slotId);
            reconcile();
            return { claimed: true, claimedCount: 1, immediateFailure: failureOf(freshFirst) || null, toastError: null };
          }
          return { claimed: false, claimedCount: 0, immediateFailure: null, toastError: readErrorToast() };
        },
        cancelSubmission(slotId) {
          pendingSnapshots.delete(slotId);
          reconcile();
        },
        attachApiTokens(slotId, tokens) {
          const slot = slots.get(slotId);
          if (!slot || !Array.isArray(tokens)) return;
          for (const t of tokens) if (t) slot.apiTokens.add(t);
        },
        inspectSlot(slotId) {
          const res = inspectInternal(slotId);
          return { status: res.status, failure: res.failure };
        },
        scrollProjectGridToTop() {
          let scrolledCount = 0;
          const seen = new Set();
          const resetIfScrollable = el => {
            if (!el || seen.has(el)) return;
            seen.add(el);
            if (el.matches?.('input, textarea, [contenteditable="true"], .ProseMirror, [role="menu"], .mat-mdc-menu-panel')) return;
            if (el.scrollHeight > el.clientHeight + 4 && el.scrollTop > 0) {
              el.scrollTop = 0;
              scrolledCount++;
            }
          };

          const seedSelectors = [
            'flow-grid-tile-container',
            'flow-tile-container',
            'cdk-virtual-scroll-viewport',
            'main'
          ];
          for (const sel of seedSelectors) {
            const first = document.querySelector(sel);
            let cur = first;
            for (let depth = 0; cur && depth < 14; depth++, cur = cur.parentElement) {
              resetIfScrollable(cur);
            }
          }

          for (const el of Array.from(document.querySelectorAll('cdk-virtual-scroll-viewport, main, [class*="scroll"], [class*="grid"], [class*="gallery"], [class*="content"]'))) {
            const r = el.getBoundingClientRect();
            if (r.width >= 300 && r.height >= 240) {
              resetIfScrollable(el);
            }
          }

          if (window.scrollY > 0 || document.documentElement.scrollTop > 0 || document.body.scrollTop > 0) {
            window.scrollTo({ top: 0, behavior: 'instant' });
            document.documentElement.scrollTop = 0;
            document.body.scrollTop = 0;
            scrolledCount++;
          }
          return { scrolledCount };
        },
        locateSlot(slotId) {
          const res = inspectInternal(slotId);
          if (res.status !== 'ready' || !res.card) {
            return { status: res.status, failure: res.failure };
          }
          const tile = videoTile(res.card) || res.card;
          const safe = ensureCardInSafeViewport(res.card, tile);
          if (!safe.rect) return { status: 'waiting', moved: safe.moved, occluded: safe.occluded };
          return {
            status: 'ready',
            tileRect: safe.rect,
            moved: safe.moved,
            occluded: safe.occluded
          };
        },
        getSlotMediaInfo(slotId) {
          const res = inspectInternal(slotId);
          if (res.status !== 'ready' || !res.card) {
            return { status: res.status, failure: res.failure, videoUrls: [] };
          }
          const tile = videoTile(res.card);
          const safe = ensureCardInSafeViewport(res.card, tile || res.card);
          const urls = [];
          const seen = new Set();
          const pushUrl = raw => {
            if (!raw || typeof raw !== 'string') return;
            const trimmed = raw.trim();
            if (!trimmed) return;
            try {
              const resolved = trimmed.startsWith('blob:') ? trimmed : new URL(trimmed, location.href).href;
              if (!/^(?:https?:|blob:)/i.test(resolved)) return;
              if (seen.has(resolved)) return;
              seen.add(resolved);
              urls.push(resolved);
            } catch {}
          };
          if (tile) {
            for (const video of Array.from(tile.querySelectorAll('video'))) {
              pushUrl(video.currentSrc);
              pushUrl(video.getAttribute('src'));
              for (const source of Array.from(video.querySelectorAll('source[src]'))) {
                pushUrl(source.getAttribute('src'));
              }
            }
          }
          return { status: 'ready', videoUrls: urls, tileRect: safe.rect || undefined, moved: safe.moved };
        },
        getSlotImageCardsInfo(slotId) {
          const res = inspectInternal(slotId);
          if (res.status !== 'ready' || !Array.isArray(res.cards)) {
            return { status: res.status, cards: [], failure: res.failure };
          }
          const cardInfos = res.cards.map((card, index) => {
            const tile = imageTile(card) || card;
            const box = tile.getBoundingClientRect();
            const tileRect = box && box.width > 0 && box.height > 0
              ? { x: box.left + box.width / 2, y: box.top + box.height / 2, width: box.width, height: box.height }
              : undefined;
            const fail = failureOf(card);
            return {
              index,
              ready: !fail && imageReady(card),
              failure: fail || undefined,
              imageUrls: collectCardImageUrls(card),
              tileRect
            };
          });
          return { status: 'ready', cards: cardInfos };
        },
        locateSlotImageCard(slotId, cardIndex) {
          const res = inspectInternal(slotId);
          if (res.status !== 'ready' || !Array.isArray(res.cards)) {
            return { status: res.status, failure: res.failure };
          }
          const card = res.cards[cardIndex];
          if (!card || !card.isConnected) return { status: 'failed', failure: '图片卡片已消失' };
          const tile = imageTile(card) || card;
          const safe = ensureCardInSafeViewport(card, tile);
          if (!safe.rect) return { status: 'waiting', moved: safe.moved, occluded: safe.occluded };
          return {
            status: 'ready',
            tileRect: safe.rect,
            moved: safe.moved,
            occluded: safe.occluded
          };
        },
        revealSlotHotbar(slotId, cardIndex) {
          const res = inspectInternal(slotId);
          const card = typeof cardIndex === 'number' && Array.isArray(res.cards) ? res.cards[cardIndex] : res.card;
          if (!card || !card.isConnected) return false;
          const tile = (typeof cardIndex === 'number' ? imageTile(card) : videoTile(card)) || card;
          dispatchCardHoverEvents(card, tile);
          return true;
        },
        getSlotMenuRect(slotId) {
          const res = inspectInternal(slotId);
          if (res.status !== 'ready' || !res.card) return null;
          const button = menuOf(res.card);
          if (!button) return null;
          const box = button.getBoundingClientRect();
          if (button.disabled || button.getAttribute('aria-disabled') === 'true' || box.width <= 0 || box.height <= 0 ||
              button.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return null;
          const cx = box.left + box.width / 2;
          const cy = box.top + box.height / 2;
          if (cx <= 0 || cy <= 0 || cx >= window.innerWidth || cy >= window.innerHeight) return null;
          const hit = document.elementFromPoint(cx, cy);
          if (hit && hit !== button && !button.contains(hit) && !res.card.contains(hit)) return null;
          return { x: cx, y: cy, width: box.width, height: box.height };
        },
        openSlotMenu(slotId) {
          const res = inspectInternal(slotId);
          if (res.status !== 'ready' || !res.card) return false;
          const tile = videoTile(res.card) || res.card;
          ensureCardInSafeViewport(res.card, tile);
          dispatchCardHoverEvents(res.card, tile);
          const button = menuOf(res.card);
          if (!button) return false;
          const box = button.getBoundingClientRect();
          if (button.disabled || button.getAttribute('aria-disabled') === 'true' || box.width <= 0 || box.height <= 0) return false;
          button.click();
          return true;
        },
        getSlotImageCardMenuRect(slotId, cardIndex) {
          const res = inspectInternal(slotId);
          if (res.status !== 'ready' || !Array.isArray(res.cards)) return null;
          const card = res.cards[cardIndex];
          if (!card || !card.isConnected) return null;
          const button = imageMenuOf(card);
          if (!button) return null;
          const box = button.getBoundingClientRect();
          if (button.disabled || button.getAttribute('aria-disabled') === 'true' || box.width <= 0 || box.height <= 0 ||
              button.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return null;
          const cx = box.left + box.width / 2;
          const cy = box.top + box.height / 2;
          if (cx <= 0 || cy <= 0 || cx >= window.innerWidth || cy >= window.innerHeight) return null;
          const hit = document.elementFromPoint(cx, cy);
          if (hit && hit !== button && !button.contains(hit) && !card.contains(hit)) return null;
          return { x: cx, y: cy, width: box.width, height: box.height };
        },
        openSlotImageCardMenu(slotId, cardIndex) {
          const res = inspectInternal(slotId);
          if (res.status !== 'ready' || !Array.isArray(res.cards)) return false;
          const card = res.cards[cardIndex];
          if (!card || !card.isConnected) return false;
          const tile = imageTile(card) || card;
          ensureCardInSafeViewport(card, tile);
          dispatchCardHoverEvents(card, tile);
          const button = imageMenuOf(card);
          if (!button) return false;
          const box = button.getBoundingClientRect();
          if (button.disabled || button.getAttribute('aria-disabled') === 'true' || box.width <= 0 || box.height <= 0) return false;
          button.click();
          return true;
        },
        listAllVideoUrls() {
          const urls = [];
          const seen = new Set();
          for (const el of Array.from(document.querySelectorAll('video, video source[src]'))) {
            const raw = el.currentSrc || el.getAttribute('src') || '';
            if (!raw) continue;
            try {
              const resolved = raw.startsWith('blob:') ? raw : new URL(raw, location.href).href;
              if (!seen.has(resolved)) {
                seen.add(resolved);
                urls.push(resolved);
              }
            } catch {}
          }
          return urls;
        },
        listAllImageUrls() {
          const urls = [];
          const seen = new Set();
          for (const el of Array.from(document.querySelectorAll('flow-image-tile img[src], flow-grid-tile-container img[src], flow-tile-container img[src]'))) {
            const raw = el.currentSrc || el.getAttribute('src') || '';
            if (!raw || raw.startsWith('data:image/svg')) continue;
            try {
              const resolved = raw.startsWith('blob:') ? raw : new URL(raw, location.href).href;
              if (!seen.has(resolved)) {
                seen.add(resolved);
                urls.push(resolved);
              }
            } catch {}
          }
          return urls;
        },
        getSlotOwnershipSignature(slotId) {
          const ownSet = new Set();
          const otherSet = new Set();
          const slot = slots.get(slotId);
          const ownCards = new Set();
          if (slot) {
            const list = Array.isArray(slot.cards) && slot.cards.length > 0 ? slot.cards : (slot.card ? [slot.card] : []);
            for (const c of list) {
              if (!c) continue;
              ownCards.add(c);
              for (const k of mediaKeys(c)) ownSet.add(k);
            }
            if (slot.mediaKeys) {
              for (const k of slot.mediaKeys) ownSet.add(k);
            }
            if (slot.apiTokens) {
              for (const t of slot.apiTokens) {
                if (t && String(t).length >= 16) ownSet.add(String(t));
              }
            }
          }
          for (const c of cards()) {
            if (ownCards.has(c)) continue;
            for (const k of mediaKeys(c)) {
              if (!ownSet.has(k)) otherSet.add(k);
            }
          }
          return {
            ownKeys: Array.from(ownSet),
            otherKeys: Array.from(otherSet)
          };
        },
        snapshotDownloadPopups() {
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 900;
          const collectPopups = () => {
            const rawNodes = new Set();
            for (const el of Array.from(document.querySelectorAll(
              'mat-snack-bar-container, .mdc-snackbar, [role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"], .cdk-overlay-pane, [data-sonner-toast], [data-sonner-toaster] li'
            ))) {
              rawNodes.add(el);
            }
            for (const el of Array.from(document.querySelectorAll('div, section, aside, article'))) {
              if (rawNodes.has(el)) continue;
              const r = el.getBoundingClientRect();
              if (r.width < 120 || r.width > 560 || r.height < 28 || r.height > 420) continue;
              if (r.right < vw * 0.52 || r.left < vw * 0.30 || r.bottom < 20 || r.top > vh - 10) continue;
              if (el.closest('header, [role="banner"], [role="menu"], .mat-mdc-menu-panel, [role="listbox"], .base-prompt-box, .ProseMirror, flow-grid-tile-container, flow-tile-container')) continue;
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.05) continue;
              const isFloating = st.position === 'fixed' || st.position === 'sticky' || st.position === 'absolute' || !!el.closest('.cdk-overlay-container');
              if (!isFloating) continue;
              rawNodes.add(el);
            }
            const visible = Array.from(rawNodes).filter(el => {
              if (!el || !el.isConnected) return false;
              if (el.closest('[role="menu"], .mat-mdc-menu-panel, [role="listbox"], .base-prompt-box, .ProseMirror, flow-grid-tile-container, flow-tile-container')) return false;
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.05) return false;
              const r = el.getBoundingClientRect();
              if (r.width < 40 || r.height < 18) return false;
              return true;
            });
            const leafOnly = visible.filter(el => !visible.some(other => other !== el && el.contains(other)));
            const results = [];
            for (const el of leafOnly) {
              const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
              const progressEl = el.querySelector('[role="progressbar"], mat-progress-bar, mat-progress-spinner, mat-spinner, progress, [class*="progress"], [class*="spinner"], svg[class*="spin"]');
              const hasProgress = Boolean(progressEl);
              if (!txt && !hasProgress) continue;
              const ariaVal = progressEl?.getAttribute?.('aria-valuenow') || '';
              results.push({
                sig: txt.slice(0, 140) + '|' + (hasProgress ? 'P:' + ariaVal : 'N'),
                text: txt.slice(0, 220),
                hasProgress,
                ariaVal
              });
            }
            return results;
          };
          return collectPopups().map(item => item.sig);
        },
        inspectDownloadPopup(baselineSignatures) {
          const baseSet = new Set(Array.isArray(baselineSignatures) ? baselineSignatures : []);
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 900;
          const downloadRe = /(?:下载|下載|导出|導出|超分|提升分辨率|正在提升|正在准备|准备中|准备下载|处理中|放大|download|upscal|upsampl|export|prepar|process|render|saving|saved|1080p|2160p|4k|2k|720p|270p|gif)/i;
          const failRe = /(?:download.*fail|fail.*download|unable to (?:download|upscal|export)|upscal.*fail|export.*fail|something went wrong|try again|下载失败|無法下載|无法下载|超分失败|导出失败|出了点问题|出错了)/i;
          const completeRe = /(?:download complete|downloaded|ready to download|下载完成|下載完成|已下载|已保存|导出完成|超分完成)/i;

          const rawNodes = new Set();
          for (const el of Array.from(document.querySelectorAll(
            'mat-snack-bar-container, .mdc-snackbar, [role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"], .cdk-overlay-pane, [data-sonner-toast], [data-sonner-toaster] li'
          ))) {
            rawNodes.add(el);
          }
          for (const el of Array.from(document.querySelectorAll('div, section, aside, article'))) {
            if (rawNodes.has(el)) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 120 || r.width > 560 || r.height < 28 || r.height > 420) continue;
            if (r.right < vw * 0.52 || r.left < vw * 0.30 || r.bottom < 20 || r.top > vh - 10) continue;
            if (el.closest('header, [role="banner"], [role="menu"], .mat-mdc-menu-panel, [role="listbox"], .base-prompt-box, .ProseMirror, flow-grid-tile-container, flow-tile-container')) continue;
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.05) continue;
            const isFloating = st.position === 'fixed' || st.position === 'sticky' || st.position === 'absolute' || !!el.closest('.cdk-overlay-container');
            if (!isFloating) continue;
            rawNodes.add(el);
          }
          const visible = Array.from(rawNodes).filter(el => {
            if (!el || !el.isConnected) return false;
            if (el.closest('[role="menu"], .mat-mdc-menu-panel, [role="listbox"], .base-prompt-box, .ProseMirror, flow-grid-tile-container, flow-tile-container')) return false;
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.05) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 40 || r.height < 18) return false;
            return true;
          });
          const leafOnly = visible.filter(el => !visible.some(other => other !== el && el.contains(other)));

          let appeared = false;
          let active = false;
          let failed = false;
          let completedHint = false;
          let bestText = null;
          let progressPercent = null;

          for (const el of leafOnly) {
            const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
            const progressEl = el.querySelector('[role="progressbar"], mat-progress-bar, mat-progress-spinner, mat-spinner, progress, [class*="progress"], [class*="spinner"], svg[class*="spin"]');
            const hasProgress = Boolean(progressEl);
            if (!txt && !hasProgress) continue;

            const ariaVal = progressEl?.getAttribute?.('aria-valuenow') || '';
            const sig = txt.slice(0, 140) + '|' + (hasProgress ? 'P:' + ariaVal : 'N');
            const isNewOrUpdated = !baseSet.has(sig);

            const isFail = failRe.test(txt);
            const isComplete = completeRe.test(txt);
            const isDl = downloadRe.test(txt) || hasProgress;

            if (!isFail && !isComplete && !isDl) continue;

            if (isNewOrUpdated) {
              appeared = true;
            }
            if (isFail && isNewOrUpdated) {
              failed = true;
              bestText = txt.slice(0, 200);
            } else if (isComplete && isNewOrUpdated) {
              completedHint = true;
              if (!bestText) bestText = txt.slice(0, 200);
            } else if (isDl && (isNewOrUpdated || hasProgress)) {
              active = true;
              if (!bestText && txt) bestText = txt.slice(0, 200);
              const pctNum = ariaVal ? Number(ariaVal) : null;
              if (pctNum !== null && Number.isFinite(pctNum) && pctNum >= 0 && pctNum <= 100) {
                progressPercent = Math.round(pctNum);
              } else {
                const m = txt.match(/(\\d{1,3})\\s*%/);
                if (m) {
                  const n = Number(m[1]);
                  if (Number.isFinite(n) && n >= 0 && n <= 100) progressPercent = n;
                }
              }
            }
          }

          return {
            appeared,
            active,
            failed,
            completedHint,
            text: bestText,
            progressPercent
          };
        },
        readToast() {
          const nodes = Array.from(document.querySelectorAll('mat-snack-bar-container, .mdc-snackbar__label, [role="alert"], .mat-mdc-snack-bar-label'));
          for (const el of nodes) {
            if (el.checkVisibility?.({ visibilityProperty: true }) === false) continue;
            const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
            if (txt) return txt.slice(0, 200);
          }
          return null;
        },
        releaseSlot(slotId) {
          pendingSnapshots.delete(slotId);
          const slot = slots.get(slotId);
          if (!slot) return;
          slots.delete(slotId);
          const allSlotCards = Array.isArray(slot.cards) && slot.cards.length > 0 ? slot.cards : (slot.card ? [slot.card] : []);
          for (const c of allSlotCards) {
            ownedCards.delete(c);
            cardToSlotId.delete(c);
            releasedCards.add(c);
            for (const k of mediaKeys(c)) releasedMedia.add(k);
          }
          for (const k of slot.mediaKeys) releasedMedia.add(k);
          if (slots.size === 0 && pendingSnapshots.size === 0) {
            for (const c of releasedCards) {
              baselineCards.add(c);
            }
            for (const k of releasedMedia) baselineMedia.add(k);
            releasedCards.clear();
            releasedMedia.clear();
          }
        },
        dispose() {
          observer.disconnect();
          for (const slot of slots.values()) {
            const allSlotCards = Array.isArray(slot.cards) && slot.cards.length > 0 ? slot.cards : (slot.card ? [slot.card] : []);
            for (const c of allSlotCards) {
              cardToSlotId.delete(c);
            }
          }
          slots.clear();
          ownedCards.clear();
          pendingSnapshots.clear();
        }
      };
    })()`,
    returnByValue: false
  });

  const objectId = handle.result?.objectId;
  if (!objectId || handle.exceptionDetails) {
    throw new Error('无法初始化 Flow 多任务卡片追踪注册表');
  }

  async function call(method: string, args: unknown[] = [], userGesture = false) {
    const response = await Runtime.callFunctionOn({
      objectId,
      functionDeclaration: `function(...a) { return this.${method}(...a); }`,
      arguments: args.map(value => ({ value })),
      returnByValue: true,
      userGesture
    });
    if (response.exceptionDetails) {
      throw new Error(`Flow 卡片注册表调用失败 (${method})`);
    }
    return response.result?.value;
  }

  return {
    ping: async () => {
      try {
        return (await call('ping')) === true;
      } catch {
        return false;
      }
    },
    beginSubmission: (slotId: string, mode: FlowMediaType = 'video', expectedCount = 1) =>
      call('beginSubmission', [slotId, mode, expectedCount]),
    claimNewCard: (slotId: string, apiTokens?: string[], mode: FlowMediaType = 'video', expectedCount = 1, allowPartial = false) =>
      call('claimNewCard', [slotId, apiTokens || [], mode, expectedCount, allowPartial]),
    cancelSubmission: async (slotId: string) => { await call('cancelSubmission', [slotId]).catch(() => {}); },
    attachApiTokens: async (slotId: string, tokens: string[]) => { await call('attachApiTokens', [slotId, tokens]).catch(() => {}); },
    inspectSlot: (slotId: string) => call('inspectSlot', [slotId]),
    scrollProjectGridToTop: async () => (await call('scrollProjectGridToTop').catch(() => ({ scrolledCount: 0 }))) || { scrolledCount: 0 },
    locateSlot: (slotId: string) => call('locateSlot', [slotId]),
    getSlotMediaInfo: (slotId: string) => call('getSlotMediaInfo', [slotId]),
    getSlotImageCardsInfo: (slotId: string) => call('getSlotImageCardsInfo', [slotId]),
    locateSlotImageCard: (slotId: string, cardIndex: number) => call('locateSlotImageCard', [slotId, cardIndex]),
    revealSlotHotbar: async (slotId: string, cardIndex?: number) =>
      Boolean(await call('revealSlotHotbar', typeof cardIndex === 'number' ? [slotId, cardIndex] : [slotId]).catch(() => false)),
    getSlotMenuRect: (slotId: string) => call('getSlotMenuRect', [slotId]),
    openSlotMenu: (slotId: string) => call('openSlotMenu', [slotId], true),
    getSlotImageCardMenuRect: (slotId: string, cardIndex: number) => call('getSlotImageCardMenuRect', [slotId, cardIndex]),
    openSlotImageCardMenu: (slotId: string, cardIndex: number) => call('openSlotImageCardMenu', [slotId, cardIndex], true),
    listAllVideoUrls: async () => (await call('listAllVideoUrls').catch(() => [])) || [],
    listAllImageUrls: async () => (await call('listAllImageUrls').catch(() => [])) || [],
    getSlotOwnershipSignature: async (slotId: string) =>
      (await call('getSlotOwnershipSignature', [slotId]).catch(() => ({ ownKeys: [], otherKeys: [] }))) || { ownKeys: [], otherKeys: [] },
    snapshotDownloadPopups: async () => (await call('snapshotDownloadPopups').catch(() => [])) || [],
    inspectDownloadPopup: async (baselineSignatures?: string[]) =>
      (await call('inspectDownloadPopup', [baselineSignatures || []]).catch(() => ({
        appeared: false,
        active: false,
        failed: false,
        completedHint: false,
        text: null,
        progressPercent: null
      }))) || {
        appeared: false,
        active: false,
        failed: false,
        completedHint: false,
        text: null,
        progressPercent: null
      },
    readToast: async () => (await call('readToast').catch(() => null)) || null,
    releaseSlot: async (slotId: string) => { await call('releaseSlot', [slotId]).catch(() => {}); },
    dispose: async () => {
      await call('dispose').catch(() => {});
      await Runtime.releaseObject({ objectId }).catch(() => {});
    }
  };
}

interface BrowserDownloadRecord {
  guid: string;
  url: string;
  suggestedFilename: string;
  state: 'inProgress' | 'completed' | 'canceled';
  receivedBytes: number;
  totalBytes: number;
  startedAt: number;
  updatedAt: number;
}

interface CapturedDirectDownloadUrl {
  url: string;
  source: 'browser' | 'network-media' | 'network-json';
  suggestedFilename?: string;
  capturedAt: number;
}

interface ActiveDownloadCaptureSession {
  slotId: string;
  mediaType: FlowMediaType;
  resolution: FlowDownloadResolution | FlowImageDownloadResolution;
  startedAt: number;
  preClickUrls: Set<string>;
  ownKeys: Set<string>;
  otherKeys: Set<string>;
  behaviorMode: 'allowAndName' | 'allow';
  confirmedStarted: boolean;
  downloadApiRequestsStarted: number;
  downloadApiRequestIds: Set<string>;
  apiFailure: string | null;
  browserDownloads: Map<string, BrowserDownloadRecord>;
  capturedUrls: CapturedDirectDownloadUrl[];
  seenCapturedUrls: Set<string>;
  pendingJsonRequestIds: Set<string>;
}

function normalizeUrlForCompare(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.hostname === 'flow.google.com' && u.pathname.startsWith('/api/')) {
      return u.origin + u.pathname.split('=')[0];
    }
    return u.origin + u.pathname;
  } catch {
    return raw;
  }
}

function extractVideoDownloadUrlsFromJson(text: string, resolution: FlowDownloadResolution): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const urlRegex = /https:\/\/[^\s"'\\<>]+/gi;
  const matches = text.match(urlRegex) || [];
  for (const rawMatch of matches) {
    const cleaned = rawMatch.replace(/\\u0026/g, '&').replace(/\\u003d/g, '=').replace(/[),.;]+$/, '');
    if (seen.has(cleaned)) continue;
    const lower = cleaned.toLowerCase();
    // 排除明显的图片缩略图、字体、脚本、静态资源与普通前端 API
    if (/\.(?:jpg|jpeg|png|webp|svg|ico|css|js|woff2?)(?:$|[?#])/i.test(lower)) continue;
    if (/thumbnail|avatar|poster|=w\d+-h\d+|lh3\.googleusercontent\.com\/a\//i.test(lower)) continue;
    const isMediaHost =
      lower.includes('storage.googleapis.com/') ||
      lower.includes('storage.cloud.google.com/') ||
      lower.includes('.googleusercontent.com/') ||
      lower.includes('flow.google.com/api/') ||
      /\.(?:mp4|webm|mov)(?:$|[?#])/i.test(lower) ||
      (resolution === '270p' && /\.gif(?:$|[?#])/i.test(lower));
    if (!isMediaHost) continue;
    seen.add(cleaned);
    results.push(cleaned);
  }
  return results;
}

function extractImageDownloadUrlsFromJson(text: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const urlRegex = /https:\/\/[^\s"'\\<>]+/gi;
  const matches = text.match(urlRegex) || [];
  for (const rawMatch of matches) {
    const cleaned = rawMatch.replace(/\\u0026/g, '&').replace(/\\u003d/g, '=').replace(/[),.;]+$/, '');
    if (seen.has(cleaned)) continue;
    const lower = cleaned.toLowerCase();
    if (/\.(?:svg|ico|css|js|woff2?|mp4|webm|mov)(?:$|[?#])/i.test(lower)) continue;
    if (/avatar|lh3\.googleusercontent\.com\/a\//i.test(lower)) continue;
    const isImageHost =
      lower.includes('storage.googleapis.com/') ||
      lower.includes('storage.cloud.google.com/') ||
      lower.includes('.googleusercontent.com/') ||
      lower.includes('flow.google.com/api/') ||
      /\.(?:png|jpe?g|webp)(?:$|[?#])/i.test(lower);
    if (!isImageHost) continue;
    seen.add(cleaned);
    results.push(cleaned);
  }
  return results;
}

interface FlowTabLane {
  laneIndex: number;
  projectName: string;
  targetId: string | null;
  frameIds: Set<string>;
  client: any | null;
  registry: FlowMultiCardRegistryHandle | null;
  busy: boolean;
  currentSlotId: string | null;
  focusEmulationActive: boolean;
  currentCaptureSlotId: string | null;
  captureRequestToSlot: Map<string, string>;
  capturedTokens: Map<string, Set<string>>;
  activeDownloadSession: ActiveDownloadCaptureSession | null;
  initialOpenedUrl?: string | null;
}

class FlowSessionCoordinator {
  readonly port: number;
  readonly slotSemaphore = new DynamicSemaphore();
  readonly projectCreateLock = new AsyncMutex();
  readonly laneWarmupLock = new AsyncMutex();
  readonly submitClickLock = new AsyncMutex();
  readonly uiInteractionLock = new AsyncMutex();
  readonly downloadDirLock = new AsyncMutex();
  private readonly sessionLock = new AsyncMutex();
  private refCount = 0;
  private lanes = new Map<number, FlowTabLane>();
  private knownProjectUrls = new Map<number, string>();
  private activeSlotIds = new Set<string>();
  private lastGenerateClickAt = 0;
  private lastLaneWarmupAt = 0;
  private isDrainingForRestart = false;
  private drainWaiters: Array<() => void> = [];
  private restartPromise: Promise<{ ok: boolean; error?: string }> | null = null;
  private readonly projectCacheFile = path.join(__dirname, 'data', 'flow_lane_projects.json');

  constructor(port: number) {
    this.port = port;
    this.loadPersistedProjectUrls();
  }

  async waitSubmitStagger(checkCancel?: () => void): Promise<void> {
    if (this.lastGenerateClickAt <= 0) return;
    const minGapMs = randomInt(2500, 4500);
    const elapsed = Date.now() - this.lastGenerateClickAt;
    const waitMs = minGapMs - elapsed;
    if (waitMs <= 0) return;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      checkCancel?.();
      await new Promise(r => setTimeout(r, Math.min(250, Math.max(20, deadline - Date.now()))));
    }
  }

  async waitColdWarmupStagger(checkCancel?: () => void): Promise<void> {
    if (this.lastLaneWarmupAt > 0) {
      const minGapMs = randomInt(1500, 2100);
      const elapsed = Date.now() - this.lastLaneWarmupAt;
      const waitMs = minGapMs - elapsed;
      if (waitMs > 0) {
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          checkCancel?.();
          await new Promise(r => setTimeout(r, Math.min(250, Math.max(20, deadline - Date.now()))));
        }
      }
    }
    this.lastLaneWarmupAt = Date.now();
  }

  markGenerateClickCompleted(): void {
    this.lastGenerateClickAt = Date.now();
  }

  private loadPersistedProjectUrls() {
    try {
      if (!fs.existsSync(this.projectCacheFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.projectCacheFile, 'utf-8'));
      if (!raw || typeof raw !== 'object') return;
      for (let idx = 0; idx < MAX_FLOW_CONCURRENCY; idx++) {
        const key = `${this.port}:${getFlowLaneProjectName(idx)}`;
        const url = raw[key];
        if (typeof url === 'string' && isFlowPage(url) && url.includes('/project/')) {
          this.knownProjectUrls.set(idx, url);
        }
      }
    } catch {}
  }

  private persistProjectUrls() {
    try {
      const dir = path.dirname(this.projectCacheFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      let existing: Record<string, string> = {};
      try {
        if (fs.existsSync(this.projectCacheFile)) {
          const parsed = JSON.parse(fs.readFileSync(this.projectCacheFile, 'utf-8'));
          if (parsed && typeof parsed === 'object') existing = parsed;
        }
      } catch {}
      for (let idx = 0; idx < MAX_FLOW_CONCURRENCY; idx++) {
        const key = `${this.port}:${getFlowLaneProjectName(idx)}`;
        const url = this.knownProjectUrls.get(idx);
        if (url && isFlowPage(url) && url.includes('/project/')) {
          existing[key] = url;
        } else {
          delete existing[key];
        }
      }
      fs.writeFileSync(this.projectCacheFile, JSON.stringify(existing, null, 2), 'utf-8');
    } catch {}
  }

  get activeSlotsCount() {
    return this.activeSlotIds.size;
  }

  get drainingForRestart() {
    return this.isDrainingForRestart;
  }

  getKnownProjectUrl(laneIndex: number): string | null {
    return this.knownProjectUrls.get(laneIndex) || null;
  }

  setKnownProjectUrl(laneIndex: number, url: string) {
    if (url && isFlowPage(url) && url.includes('/project/')) {
      const prev = this.knownProjectUrls.get(laneIndex);
      this.knownProjectUrls.set(laneIndex, url);
      if (prev !== url) {
        this.persistProjectUrls();
      }
    }
  }

  clearKnownProjectUrl(laneIndex: number) {
    if (this.knownProjectUrls.delete(laneIndex)) {
      this.persistProjectUrls();
    }
  }

  async waitUntilNotDraining(checkCancel?: () => void): Promise<void> {
    while (this.isDrainingForRestart) {
      if (checkCancel) checkCancel();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        this.drainWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private notifyDrainWaiters() {
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const wake of waiters) {
      try { wake(); } catch {}
    }
  }

  registerActiveSlot(slotId: string) {
    this.activeSlotIds.add(slotId);
  }

  unregisterActiveSlot(slotId: string) {
    this.activeSlotIds.delete(slotId);
  }

  startApiCapture(lane: FlowTabLane, slotId: string) {
    lane.currentCaptureSlotId = slotId;
    if (!lane.capturedTokens.has(slotId)) lane.capturedTokens.set(slotId, new Set());
  }

  stopApiCapture(lane: FlowTabLane, slotId: string) {
    if (lane.currentCaptureSlotId === slotId) lane.currentCaptureSlotId = null;
  }

  getCapturedTokens(lane: FlowTabLane, slotId: string): string[] {
    return Array.from(lane.capturedTokens.get(slotId) || []);
  }

  async acquireFocusEmulation(lane: FlowTabLane): Promise<void> {
    if (!lane.focusEmulationActive && lane.client?.Emulation) {
      lane.focusEmulationActive = true;
      await lane.client.Emulation.setFocusEmulationEnabled({ enabled: true }).catch(() => {});
    }
  }

  async releaseFocusEmulation(lane: FlowTabLane): Promise<void> {
    if (lane.focusEmulationActive) {
      lane.focusEmulationActive = false;
      if (lane.client?.Emulation) {
        await lane.client.Emulation.setFocusEmulationEnabled({ enabled: false }).catch(() => {});
      }
    }
  }

  async setDownloadBehavior(lane: FlowTabLane, downloadPath: string): Promise<'allowAndName' | 'allow'> {
    if (!lane.client) return 'allow';
    try {
      await lane.client.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath,
        eventsEnabled: true
      });
      return 'allowAndName';
    } catch {
      try {
        await lane.client.send('Browser.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath,
          eventsEnabled: true
        });
        return 'allow';
      } catch {
        await lane.client.send('Page.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath
        }).catch(() => {});
        return 'allow';
      }
    }
  }

  getActiveDownloadLaneCount(): number {
    let count = 0;
    for (const l of this.lanes.values()) {
      if (l.activeDownloadSession) count++;
    }
    return count;
  }

  startDownloadCapture(
    lane: FlowTabLane,
    resolution: FlowDownloadResolution | FlowImageDownloadResolution,
    preClickUrls: string[],
    mediaType: FlowMediaType = 'video',
    options?: {
      slotId?: string;
      ownKeys?: string[];
      otherKeys?: string[];
      behaviorMode?: 'allowAndName' | 'allow';
    }
  ): ActiveDownloadCaptureSession {
    const normalizedPre = new Set<string>();
    for (const u of preClickUrls) {
      normalizedPre.add(u);
      normalizedPre.add(normalizeUrlForCompare(u));
    }
    const ownKeys = new Set<string>((options?.ownKeys || []).filter(Boolean));
    const otherKeys = new Set<string>((options?.otherKeys || []).filter(k => Boolean(k) && !ownKeys.has(k)));
    const session: ActiveDownloadCaptureSession = {
      slotId: options?.slotId || lane.currentSlotId || '',
      mediaType,
      resolution,
      startedAt: Date.now(),
      preClickUrls: normalizedPre,
      ownKeys,
      otherKeys,
      behaviorMode: options?.behaviorMode || 'allow',
      confirmedStarted: false,
      downloadApiRequestsStarted: 0,
      downloadApiRequestIds: new Set(),
      apiFailure: null,
      browserDownloads: new Map(),
      capturedUrls: [],
      seenCapturedUrls: new Set(),
      pendingJsonRequestIds: new Set()
    };
    lane.activeDownloadSession = session;
    return session;
  }

  stopDownloadCapture(lane: FlowTabLane, session?: ActiveDownloadCaptureSession) {
    if (!session || lane.activeDownloadSession === session) {
      lane.activeDownloadSession = null;
    }
  }

  private urlBelongsToOtherCard(session: ActiveDownloadCaptureSession, url: string): boolean {
    if (!url || session.otherKeys.size === 0) return false;
    const norm = normalizeUrlForCompare(url);
    for (const own of session.ownKeys) {
      if (own.length >= 12 && (url.includes(own) || norm.includes(own))) {
        return false;
      }
    }
    for (const other of session.otherKeys) {
      if (other.length >= 12 && (url.includes(other) || norm.includes(other))) {
        return true;
      }
    }
    return false;
  }

  private recordCapturedDownloadUrl(
    session: ActiveDownloadCaptureSession,
    url: string,
    source: CapturedDirectDownloadUrl['source'],
    suggestedFilename?: string
  ) {
    if (!url || !/^(?:https?:|blob:)/i.test(url)) return;
    if (session.seenCapturedUrls.has(url)) return;
    if (source !== 'browser') {
      if (session.mediaType === 'image') {
        if (session.preClickUrls.has(url)) return;
      } else {
        const norm = normalizeUrlForCompare(url);
        if (session.preClickUrls.has(url) || session.preClickUrls.has(norm)) return;
      }
      if (this.urlBelongsToOtherCard(session, url)) {
        console.warn(`[FlowAI-直链捕获] 🛡️ 拦截到属于页面其他历史卡片的媒体直链 (${source})，已拒绝防止串片`);
        return;
      }
    }
    session.seenCapturedUrls.add(url);
    session.capturedUrls.push({
      url,
      source,
      suggestedFilename,
      capturedAt: Date.now()
    });
    console.log(`[FlowAI-直链捕获] 📡 捕获下载直链 (${source}): ${url.slice(0, 110)}${url.length > 110 ? '...' : ''}`);
  }

  private createLaneObj(laneIndex: number): FlowTabLane {
    return {
      laneIndex,
      projectName: getFlowLaneProjectName(laneIndex),
      targetId: null,
      frameIds: new Set<string>(),
      client: null,
      registry: null,
      busy: false,
      currentSlotId: null,
      focusEmulationActive: false,
      currentCaptureSlotId: null,
      captureRequestToSlot: new Map(),
      capturedTokens: new Map(),
      activeDownloadSession: null
    };
  }

  private async disposeLaneClient(lane: FlowTabLane, clearTarget = false): Promise<void> {
    lane.currentCaptureSlotId = null;
    lane.captureRequestToSlot.clear();
    lane.capturedTokens.clear();
    lane.activeDownloadSession = null;
    lane.focusEmulationActive = false;
    lane.frameIds.clear();
    if (lane.registry) {
      await lane.registry.dispose().catch(() => {});
      lane.registry = null;
    }
    if (lane.client) {
      try { await lane.client.close(); } catch {}
      lane.client = null;
    }
    if (clearTarget) {
      lane.targetId = null;
    }
  }

  private urlMatchesProjectPath(tabUrl: string, knownUrl: string | null): boolean {
    if (!tabUrl || !knownUrl) return false;
    try {
      const a = new URL(tabUrl);
      const b = new URL(knownUrl);
      return a.pathname === b.pathname && b.pathname.includes('/project/');
    } catch {
      return false;
    }
  }

  private async ensureLaneClientLocked(lane: FlowTabLane, worker?: WorkerFlowOptions): Promise<any> {
    if (lane.client) {
      try {
        await lane.client.Runtime.evaluate({ expression: '1', returnByValue: true });
      } catch {
        await this.disposeLaneClient(lane, true);
      }
    }

    if (!lane.client) {
      const launched = await ensureBrowserLaunched({ flow: Boolean(worker) || this.port === FLOW_CHROME_PORT });
      if (!launched) {
        throw new Error('无法启动受控 Chrome 浏览器');
      }

      const targets = await CDP.List({ port: this.port });
      const pageTargets = (Array.isArray(targets) ? targets : []).filter((t: any) => t && t.type === 'page' && t.id);

      const claimedTargetIds = new Set<string>();
      for (const other of this.lanes.values()) {
        if (other.laneIndex !== lane.laneIndex && other.targetId) {
          claimedTargetIds.add(other.targetId);
        }
      }
      const otherKnownUrls = Array.from(this.knownProjectUrls.entries())
        .filter(([idx]) => idx !== lane.laneIndex)
        .map(([, u]) => u);

      const myKnownUrl = this.knownProjectUrls.get(lane.laneIndex) || null;
      const unclaimedPages = pageTargets.filter((t: any) => !claimedTargetIds.has(t.id));

      const exactProjectTitleRe = (name: string) => {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`^${escaped}(?:$| [|–—-] )`);
      };
      const myTitleRe = exactProjectTitleRe(lane.projectName);
      const otherLaneTitleRes = Array.from({ length: MAX_FLOW_CONCURRENCY }, (_, idx) => idx)
        .filter(idx => idx !== lane.laneIndex)
        .map(idx => exactProjectTitleRe(getFlowLaneProjectName(idx)));

      let flowTarget: any = null;
      // 1. 优先复用本槽位上次绑定的标签页
      if (lane.targetId) {
        flowTarget = unclaimedPages.find((t: any) => t.id === lane.targetId) || null;
      }
      // 2. 其次复用已打开本槽位专属项目 URL 的空闲标签页
      if (!flowTarget && myKnownUrl) {
        flowTarget = unclaimedPages.find((t: any) => this.urlMatchesProjectPath(String(t.url || ''), myKnownUrl)) || null;
      }
      // 3. 跨重启复用：按标签页标题精确匹配本槽位专属项目（如 Archive / Archive-2 ...），避免重启后重复开标签
      if (!flowTarget) {
        flowTarget = unclaimedPages.find((t: any) => {
          const u = String(t.url || '');
          const title = String(t.title || '').trim();
          return isFlowPage(u) && myTitleRe.test(title);
        }) || null;
      }
      // 4. 槽位 0 (Archive) 可复用尚未归属其他槽位的任意 Flow 标签页
      if (!flowTarget && lane.laneIndex === 0) {
        flowTarget = unclaimedPages.find((t: any) => {
          const u = String(t.url || '');
          const title = String(t.title || '').trim();
          if (!isFlowPage(u)) return false;
          if (otherKnownUrls.some(otherUrl => this.urlMatchesProjectPath(u, otherUrl))) return false;
          if (otherLaneTitleRes.some(re => re.test(title))) return false;
          return true;
        }) || null;
      }
      // 5. 否则为本槽位新开一个专属标签页（固定复用，后续并发不再重复新建）
      lane.initialOpenedUrl = null;
      if (!flowTarget) {
        const openUrl = myKnownUrl && isFlowPage(myKnownUrl) ? myKnownUrl : FLOW_HOME_URL;
        console.log(`[FlowAI-多标签] 🗂️ 为并发槽位 #${lane.laneIndex + 1} (${lane.projectName}) 打开专属标签页...`);
        flowTarget = await CDP.New({ url: openUrl, port: this.port });
        lane.initialOpenedUrl = openUrl;
        await new Promise(r => setTimeout(r, randomInt(350, 600)));
      }

      const client = await CDP({ target: flowTarget.id, port: this.port });
      await client.Network.enable();
      await client.Page.enable();
      await client.Runtime.enable();
      await client.DOM.enable();

      // 追踪本标签页的所有 Frame ID，用于在多并发标签页间精准隔离 Browser.downloadWillBegin 事件
      lane.frameIds.clear();
      const collectFrameTree = (node: any) => {
        if (!node) return;
        if (node.frame?.id) lane.frameIds.add(String(node.frame.id));
        if (Array.isArray(node.childFrames)) {
          for (const child of node.childFrames) collectFrameTree(child);
        }
      };
      try {
        const treeRes = await client.Page.getFrameTree();
        collectFrameTree(treeRes?.frameTree);
      } catch {}
      client.Page.frameAttached((params: any) => {
        if (params?.frameId) lane.frameIds.add(String(params.frameId));
      });
      client.Page.frameNavigated((params: any) => {
        if (params?.frame?.id) lane.frameIds.add(String(params.frame.id));
      });

      // 监听浏览器原生下载事件（按 frameId 严格隔离，绝不串领其他标签页的延迟下载）
      client.on('Browser.downloadWillBegin', (params: any) => {
        const dlSession = lane.activeDownloadSession;
        if (!dlSession || !params?.guid) return;
        const frameId = params?.frameId ? String(params.frameId) : '';
        if (frameId && lane.frameIds.size > 0 && !lane.frameIds.has(frameId)) {
          return;
        }
        if (!frameId && this.getActiveDownloadLaneCount() > 1) {
          return;
        }
        const now = Date.now();
        const url = String(params.url || '');
        if (url && this.urlBelongsToOtherCard(dlSession, url)) {
          console.warn(`[FlowAI-下载事件][${lane.projectName}] 🛡️ 忽略属于页面其他历史卡片的浏览器下载事件`);
          return;
        }
        const suggestedFilename = String(params.suggestedFilename || '');
        dlSession.confirmedStarted = true;
        dlSession.browserDownloads.set(params.guid, {
          guid: params.guid,
          url,
          suggestedFilename,
          state: 'inProgress',
          receivedBytes: 0,
          totalBytes: 0,
          startedAt: now,
          updatedAt: now
        });
        console.log(`[FlowAI-下载事件][${lane.projectName}] ⬇️ 浏览器开始下载: ${suggestedFilename || params.guid}`);
        if (url) {
          this.recordCapturedDownloadUrl(dlSession, url, 'browser', suggestedFilename);
        }
      });

      client.on('Browser.downloadProgress', (params: any) => {
        const dlSession = lane.activeDownloadSession;
        if (!dlSession || !params?.guid) return;
        const rec = dlSession.browserDownloads.get(params.guid);
        if (!rec) return;
        rec.receivedBytes = Number(params.receivedBytes || rec.receivedBytes || 0);
        rec.totalBytes = Number(params.totalBytes || rec.totalBytes || 0);
        rec.updatedAt = Date.now();
        if (params.state === 'completed' || params.state === 'canceled' || params.state === 'inProgress') {
          rec.state = params.state;
        }
        if (params.state === 'completed') {
          console.log(`[FlowAI-下载事件][${lane.projectName}] ✅ 浏览器报告下载完成: ${rec.suggestedFilename || rec.guid} (${(rec.receivedBytes / 1024 / 1024).toFixed(2)} MB)`);
        } else if (params.state === 'canceled') {
          console.warn(`[FlowAI-下载事件][${lane.projectName}] ⚠️ 浏览器下载被取消/中断: ${rec.suggestedFilename || rec.guid}，准备切换直链直接拉取`);
        }
      });

      // 监听本标签页发出的 Flow 导出/超分接口请求（用于判断点击下载后网页是否真的响应）
      client.Network.requestWillBeSent((params: any) => {
        const dlSession = lane.activeDownloadSession;
        if (!dlSession || !params?.requestId) return;
        const reqUrl: string = String(params?.request?.url || '');
        const reqMethod: string = String(params?.request?.method || 'GET').toUpperCase();
        if (
          /(?:flow\.google\.com|aisandbox-pa\.googleapis\.com|labs\.google)/i.test(reqUrl) &&
          /(?:upsampl|upscal|download|export|transcod|gif)/i.test(reqUrl) &&
          !/(?:listProjects|getProject|listWorkflows|listMedia|thumbnail|avatar)/i.test(reqUrl)
        ) {
          dlSession.downloadApiRequestsStarted++;
          dlSession.downloadApiRequestIds.add(params.requestId);
          dlSession.confirmedStarted = true;
          console.log(`[FlowAI-下载请求][${lane.projectName}] 📡 捕获到 Flow 导出/超分请求 (${reqMethod}): ${reqUrl.slice(0, 100)}`);
        }
      });

      // 监听本标签页专属的 Flow 接口返回与下载直链（严禁把普通 alt=media 预览流误当成下载直链）
      client.Network.responseReceived((params: any) => {
        const url: string = params?.response?.url || '';
        const status: number = Number(params?.response?.status || 0);
        const mime: string = (params?.response?.mimeType || '').toLowerCase();
        const headersObj: Record<string, string> = params?.response?.headers || {};
        const disposition = String(
          headersObj['content-disposition'] || headersObj['Content-Disposition'] || ''
        ).toLowerCase();

        const slotId = lane.currentCaptureSlotId;
        if (
          slotId &&
          status >= 200 &&
          status < 300 &&
          (mime.includes('json') || mime.includes('text')) &&
          /(?:flow\.google\.com|aisandbox-pa\.googleapis\.com|labs\.google)/i.test(url) &&
          /(?:generate|video|image|batch|media|workflow|project|operations)/i.test(url)
        ) {
          lane.captureRequestToSlot.set(params.requestId, slotId);
        }

        // 任务执行期被动嗅探官方余额接口响应，零额外点击即可实时同步真实积分
        if (
          status >= 200 &&
          status < 300 &&
          (mime.includes('json') || mime.includes('text')) &&
          /(?:aisandbox-pa\.googleapis\.com\/v1\/(?:credits|user:getCredits)|\/fx\/api\/trpc\/(?:videoFx\.getVideoCreditStatus|credits\.getCredits|user\.getCreditStatus))/i.test(url)
        ) {
          lane.captureRequestToSlot.set(params.requestId, '__PASSIVE_CREDITS__');
        }

        const dlSession = lane.activeDownloadSession;
        if (dlSession) {
          if (dlSession.downloadApiRequestIds.has(params.requestId) && status >= 400) {
            dlSession.apiFailure = `Flow 导出/超分接口返回 HTTP ${status}`;
            console.warn(`[FlowAI-下载请求][${lane.projectName}] ❌ ${dlSession.apiFailure}`);
            return;
          }
          if (status >= 200 && status < 300) {
            const isExplicitAttachment =
              disposition.includes('attachment') && !mime.includes('html') && !mime.includes('json');
            // 仅捕获显式附件下载头或明确的 upsample/upscale/export/download 导出流，彻底移除通用的 alt=media 预览流嗅探
            const isExplicitExportMedia =
              dlSession.mediaType === 'image'
                ? /^image\/(?:png|jpeg|jpg|webp)$/i.test(mime) &&
                  /(?:upsampl|upscal|download|export)/i.test(url)
                : (mime.startsWith('video/') || (dlSession.resolution === '270p' && mime === 'image/gif')) &&
                  /(?:upsampl|upscal|download|export|1080p?|2160p?|4k|gif)/i.test(url);

            if (isExplicitAttachment || isExplicitExportMedia) {
              if (isExplicitAttachment) {
                dlSession.confirmedStarted = true;
              }
              this.recordCapturedDownloadUrl(dlSession, url, 'network-media');
            } else if (
              (mime.includes('json') || mime.includes('text')) &&
              /(?:flow\.google\.com|aisandbox-pa\.googleapis\.com|labs\.google)/i.test(url) &&
              /(?:upsampl|upscal|download|export|gif)/i.test(url) &&
              !/(?:listProjects|getProject|listWorkflows|listMedia)/i.test(url)
            ) {
              dlSession.pendingJsonRequestIds.add(params.requestId);
            }
          }
        }
      });

      client.Network.loadingFinished(async (params: any) => {
        const requestId = params?.requestId;
        if (!requestId) return;

        const slotId = lane.captureRequestToSlot.get(requestId);
        const dlSession = lane.activeDownloadSession;
        const isDownloadJson = !!(dlSession && dlSession.pendingJsonRequestIds.has(requestId));

        if (!slotId && !isDownloadJson) return;
        if (slotId) lane.captureRequestToSlot.delete(requestId);
        if (isDownloadJson && dlSession) dlSession.pendingJsonRequestIds.delete(requestId);

        try {
          const bodyRes = await client.Network.getResponseBody({ requestId });
          const text: string = bodyRes?.body || '';
          if (!text) return;

          if (slotId === '__PASSIVE_CREDITS__') {
            try {
              const parsed = JSON.parse(text.replace(/^\)\]\}'\s*/, '').trim());
              const found = extractReliableCreditsFromJson(parsed);
              if (found !== null) {
                saveObservedCreditsCache(this.port, found, 'passive-api');
              }
            } catch {}
            return;
          }

          if (slotId) {
            const matches = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
            if (matches.length > 0) {
              let bucket = lane.capturedTokens.get(slotId);
              if (!bucket) {
                bucket = new Set();
                lane.capturedTokens.set(slotId, bucket);
              }
              const uniqueNew: string[] = [];
              for (const tok of matches.slice(0, 12)) {
                if (!bucket.has(tok)) {
                  bucket.add(tok);
                  uniqueNew.push(tok);
                }
              }
              if (uniqueNew.length > 0 && lane.registry) {
                await lane.registry.attachApiTokens(slotId, uniqueNew).catch(() => {});
              }
            }
          }

          if (isDownloadJson && dlSession && lane.activeDownloadSession === dlSession) {
            const foundUrls =
              dlSession.mediaType === 'image'
                ? extractImageDownloadUrlsFromJson(text)
                : extractVideoDownloadUrlsFromJson(text, dlSession.resolution as FlowDownloadResolution);
            for (const foundUrl of foundUrls) {
              this.recordCapturedDownloadUrl(dlSession, foundUrl, 'network-json');
            }
          }
        } catch {}
      });

      lane.targetId = flowTarget.id;
      lane.client = client;
      lane.registry = null;
    }

    return lane.client;
  }

  async acquireSession(worker?: WorkerFlowOptions): Promise<void> {
    await this.sessionLock.runExclusive(async () => {
      const launched = await ensureBrowserLaunched({ flow: Boolean(worker) || this.port === FLOW_CHROME_PORT });
      if (!launched) {
        throw new Error('无法启动受控 Chrome 浏览器');
      }
      this.refCount++;
    });
  }

  async acquireLane(slotId: string, worker?: WorkerFlowOptions): Promise<FlowTabLane> {
    return this.sessionLock.runExclusive(async () => {
      let chosen: FlowTabLane | null = null;
      for (let idx = 0; idx < MAX_FLOW_CONCURRENCY; idx++) {
        const existing = this.lanes.get(idx);
        if (!existing) {
          const created = this.createLaneObj(idx);
          this.lanes.set(idx, created);
          chosen = created;
          break;
        }
        if (!existing.busy) {
          chosen = existing;
          break;
        }
      }
      if (!chosen) {
        // 兜底：若并发动态调高，追加新槽位
        const nextIdx = this.lanes.size;
        const created = this.createLaneObj(nextIdx);
        this.lanes.set(nextIdx, created);
        chosen = created;
      }

      chosen.busy = true;
      chosen.currentSlotId = slotId;
      try {
        await this.ensureLaneClientLocked(chosen, worker);
        return chosen;
      } catch (err) {
        chosen.busy = false;
        chosen.currentSlotId = null;
        throw err;
      }
    });
  }

  async ensureLaneLiveClient(lane: FlowTabLane, worker?: WorkerFlowOptions): Promise<any> {
    return this.sessionLock.runExclusive(async () => {
      return this.ensureLaneClientLocked(lane, worker);
    });
  }

  async ensureLaneRegistry(lane: FlowTabLane): Promise<FlowMultiCardRegistryHandle> {
    if (lane.registry && (await lane.registry.ping())) {
      return lane.registry;
    }
    lane.registry = await createFlowMultiCardRegistry(lane.client.Runtime);
    return lane.registry;
  }

  async releaseLane(lane: FlowTabLane, slotId?: string): Promise<void> {
    await this.sessionLock.runExclusive(async () => {
      if (slotId) {
        lane.capturedTokens.delete(slotId);
        if (lane.currentCaptureSlotId === slotId) lane.currentCaptureSlotId = null;
      } else {
        lane.currentCaptureSlotId = null;
        lane.capturedTokens.clear();
      }
      lane.captureRequestToSlot.clear();
      lane.activeDownloadSession = null;
      if (lane.focusEmulationActive) {
        lane.focusEmulationActive = false;
        if (lane.client?.Emulation) {
          await lane.client.Emulation.setFocusEmulationEnabled({ enabled: false }).catch(() => {});
        }
      }
      if (!slotId || lane.currentSlotId === slotId) {
        lane.busy = false;
        lane.currentSlotId = null;
      }
    });
  }

  /**
   * 销毁当前故障标签页并新开一个完全干净的 Flow 标签页（不干扰同机其他并发标签页，
   * 且先开新标签再关旧标签，确保即使只有 1 个标签页也不会导致整个 Chrome 退出）。
   */
  async recycleLaneTab(lane: FlowTabLane, slotId?: string, reason?: string): Promise<void> {
    await this.sessionLock.runExclusive(async () => {
      const oldTargetId = lane.targetId;
      const openUrl = this.knownProjectUrls.get(lane.laneIndex) || FLOW_HOME_URL;
      console.log(
        `[FlowAI-标签重建][${lane.projectName}] ♻️ 关闭风控污染标签页并新开干净 Flow 标签页${reason ? ` (${reason.slice(0, 80)})` : ''}...`
      );

      await this.disposeLaneClient(lane, true);

      try {
        // 先新开干净标签页，再关闭旧标签页，避免关闭最后一个标签导致 Chrome 进程直接退出
        const freshTarget = await CDP.New({ url: openUrl, port: this.port });
        if (freshTarget?.id) {
          lane.targetId = freshTarget.id;
          lane.initialOpenedUrl = openUrl;
        }
      } catch (err: any) {
        console.warn(`[FlowAI-标签重建][${lane.projectName}] 新开标签页警告: ${err?.message || err}`);
      }

      if (oldTargetId && oldTargetId !== lane.targetId) {
        try {
          await CDP.Close({ id: oldTargetId, port: this.port });
        } catch (err: any) {
          console.warn(`[FlowAI-标签重建][${lane.projectName}] 关闭旧标签页警告: ${err?.message || err}`);
        }
      }

      if (!slotId || lane.currentSlotId === slotId) {
        lane.busy = false;
        lane.currentSlotId = null;
      }
    });
  }

  async forceDisposeClient(): Promise<void> {
    await this.sessionLock.runExclusive(async () => {
      for (const lane of this.lanes.values()) {
        await this.disposeLaneClient(lane, true);
        lane.busy = false;
        lane.currentSlotId = null;
      }
      this.lanes.clear();
    });
  }

  /**
   * 排空保护 + 安全重启受控 Chrome：
   * 1. 置位 isDrainingForRestart，暂停新任务进入提交区；
   * 2. 等待同机其余并发槽位全部完成（绝不打断正在渲染的兄弟任务）；
   * 3. 释放所有标签页的 CDP 会话并仅重启当前端口对应的受控 Chrome；
   * 4. 解除排空锁并唤醒等待队列。
   */
  async drainAndRestartBrowser(options: {
    excludeSlotId?: string;
    reason?: string;
    onStatus?: (msg: string) => void;
    maxWaitMs?: number;
  } = {}): Promise<{ ok: boolean; error?: string }> {
    if (this.restartPromise) {
      return this.restartPromise;
    }

    this.restartPromise = (async () => {
      this.isDrainingForRestart = true;
      const maxWaitMs = Math.max(15_000, options.maxWaitMs ?? 8 * 60 * 1000);
      const startTs = Date.now();

      try {
        const hasActiveLocalServerImageJobs = (): number => {
          if (this.port === FLOW_CHROME_PORT) return 0;
          let count = 0;
          try {
            const row = db
              .prepare(
                "SELECT COUNT(*) as count FROM tasks WHERE type = 'image' AND status = 'running' AND (worker_id IS NULL OR worker_id = 'local-server-id')"
              )
              .get() as { count?: number } | undefined;
            count = Math.max(count, Number(row?.count || 0));
          } catch {}
          if (count === 0) {
            for (const p of jobProgress.values()) {
              if (p?.status === 'running') {
                count++;
                break;
              }
            }
          }
          return count;
        };

        while (true) {
          let otherActiveCount = 0;
          for (const id of this.activeSlotIds) {
            if (id !== options.excludeSlotId) otherActiveCount++;
          }
          const activeImageCount = hasActiveLocalServerImageJobs();
          if (otherActiveCount === 0 && activeImageCount === 0) break;
          if (Date.now() - startTs > maxWaitMs) {
            if (activeImageCount > 0) {
              console.warn(`[FlowAI-自愈] 端口 ${this.port} 上仍有 ${activeImageCount} 个本机生图任务在执行，跳过强制重启受控 Chrome 以免误杀生图`);
              return { ok: false, error: '当前有本机 AI 生图任务共用该浏览器端口，已跳过重启以保护生图任务' };
            }
            console.warn(`[FlowAI-自愈] 等待同机其他 ${otherActiveCount} 个并发槽位排空超时，继续执行安全重启`);
            break;
          }
          if (activeImageCount > 0) {
            options.onStatus?.(`⏳ 等待同机 ${activeImageCount} 个 AI 生图任务结束后安全重启浏览器...`);
          } else {
            options.onStatus?.(`⏳ 等待同机其他 ${otherActiveCount} 个并发任务结束后安全重启浏览器...`);
          }
          await new Promise(r => setTimeout(r, 1200));
        }

        options.onStatus?.('🔄 正在安全重启受控 Chrome 浏览器...');
        await this.forceDisposeClient();

        const res = await restartControlledFlowBrowser({
          flow: this.port === FLOW_CHROME_PORT,
          reason: options.reason
        });
        return res;
      } finally {
        this.isDrainingForRestart = false;
        this.restartPromise = null;
        this.notifyDrainWaiters();
      }
    })();

    return this.restartPromise;
  }

  async releaseSession(): Promise<void> {
    await this.sessionLock.runExclusive(async () => {
      this.refCount = Math.max(0, this.refCount - 1);
      if (this.refCount === 0) {
        // 断开 CDP 连接，保留标签页与项目地址缓存，下次批量提交可秒连原项目继续复用
        for (const lane of this.lanes.values()) {
          await this.disposeLaneClient(lane, false);
          lane.busy = false;
          lane.currentSlotId = null;
        }
      }
    });
  }
}

const flowCoordinators = new Map<number, FlowSessionCoordinator>();

function getFlowCoordinator(port: number): FlowSessionCoordinator {
  let coordinator = flowCoordinators.get(port);
  if (!coordinator) {
    coordinator = new FlowSessionCoordinator(port);
    flowCoordinators.set(port, coordinator);
  }
  return coordinator;
}

export async function drainAndRestartFlowBrowser(
  port = FLOW_CHROME_PORT,
  reason?: string,
  onStatus?: (msg: string) => void
): Promise<{ ok: boolean; error?: string }> {
  const coordinator = getFlowCoordinator(port);
  return coordinator.drainAndRestartBrowser({ reason, onStatus });
}

/**
 * 将浏览器下载目录中已落盘的单个视频/GIF 移入目标视频库
 */
async function moveCompletedDownloadFileToLibrary(
  sourceFile: string,
  systemDownloadsDir: string,
  userVideoDir: string,
  resolution: FlowDownloadResolution
): Promise<string | null> {
  if (!fs.existsSync(userVideoDir)) {
    fs.mkdirSync(userVideoDir, { recursive: true });
  }
  const oldPath = path.join(systemDownloadsDir, sourceFile);
  if (!fs.existsSync(oldPath)) return null;

  await new Promise(r => setTimeout(r, 800));
  if (!fs.existsSync(oldPath)) return null;

  const check = validateDownloadedMediaFile(oldPath, resolution);
  if (!check.valid) {
    console.warn(`[FlowAI-下载监控] ⚠️ 忽略无效落盘文件 ${sourceFile}: ${check.reason}`);
    return null;
  }

  const ext = path.extname(sourceFile).toLowerCase() || check.ext;
  const targetFilename = `flow_video_${Date.now()}_${randomInt(100, 999)}${ext === '.gif' || check.ext === '.gif' ? '.mp4' : check.ext}`;
  const newPath = path.join(userVideoDir, targetFilename);

  if (ext === '.gif' || check.ext === '.gif') {
    await convertFlowGif(oldPath, newPath);
    await fs.promises.rm(oldPath, { force: true }).catch(() => {});
  } else {
    try {
      fs.renameSync(oldPath, newPath);
    } catch {
      fs.copyFileSync(oldPath, newPath);
      await fs.promises.rm(oldPath, { force: true }).catch(() => {});
    }
  }
  console.log(`[FlowAI-下载监控] 📦 视频已移入视频库目录: ${newPath}`);
  return targetFilename;
}

/**
 * 12 秒下载启动确认门禁：
 * 点击分辨率选项后，必须至少命中以下 3 个真实启动信号之一才算 Flow 真正接单：
 *   1. Flow 右侧/右下角弹出新的下载/超分进度浮框
 *   2. 浏览器触发 Browser.downloadWillBegin 事件（或单通道 allow 模式下出现新临时文件）
 *   3. 当前标签页真实发出了 Flow 导出/超分接口请求
 * 若 12 秒内全部未命中，立即快失败重试，绝不干等 5~10 分钟或长期占锁！
 */
async function waitForFlowDownloadStartupConfirmation(
  registry: FlowMultiCardRegistryHandle,
  dlSession: ActiveDownloadCaptureSession,
  baselinePopups: string[],
  clickTime: number,
  stagingDir: string,
  existingFiles: Set<string>,
  allowFilesystemCheck: () => boolean,
  stepPrefix: string,
  checkCancel?: () => void,
  maxGateMs = 12_000
): Promise<{
  confirmed: boolean;
  reason?: string;
  popupActive: boolean;
  popupText?: string | null;
  retryableError?: string;
}> {
  const deadline = Date.now() + maxGateMs;
  let lastPopupText: string | null = null;

  while (Date.now() < deadline) {
    checkCancel?.();
    await new Promise(r => setTimeout(r, 500));
    checkCancel?.();

    if (dlSession.apiFailure) {
      return { confirmed: false, popupActive: false, retryableError: dlSession.apiFailure };
    }

    // 信号 1：浏览器原生下载已启动（已按 frameId 严格隔离）
    if (dlSession.browserDownloads.size > 0) {
      dlSession.confirmedStarted = true;
      console.log(`${stepPrefix} ✅ [启动确认] 浏览器已发起原生下载，退出前台短锁进入并行等待`);
      return { confirmed: true, reason: 'browser-event', popupActive: false };
    }

    // 信号 2：Flow 右侧/右下角下载进度浮框出现（或直接提示失败）
    const popup = await registry.inspectDownloadPopup(baselinePopups);
    if (popup.failed) {
      return {
        confirmed: false,
        popupActive: false,
        retryableError: `Flow 右侧下载框提示失败: ${popup.text || '下载失败'}`
      };
    }
    if (popup.appeared || popup.active || popup.completedHint) {
      dlSession.confirmedStarted = true;
      lastPopupText = popup.text;
      console.log(
        `${stepPrefix} ✅ [启动确认] 检测到 Flow 右侧下载进度框${popup.text ? ` (${popup.text.slice(0, 60)})` : ''}，确认下载已启动`
      );
      return {
        confirmed: true,
        reason: 'right-popup',
        popupActive: popup.active,
        popupText: lastPopupText
      };
    }

    // 信号 3：当前标签页已真实发出 Flow 导出/超分接口请求
    if (dlSession.downloadApiRequestsStarted > 0 || dlSession.confirmedStarted) {
      dlSession.confirmedStarted = true;
      console.log(`${stepPrefix} ✅ [启动确认] 已捕获 Flow 导出/超分接口请求，确认下载已启动`);
      return { confirmed: true, reason: 'api-request', popupActive: false };
    }

    // 兜底信号（仅在非 allowAndName 且无并发争抢时检查暂存目录新文件）
    if (allowFilesystemCheck() && fs.existsSync(stagingDir)) {
      try {
        for (const f of fs.readdirSync(stagingDir)) {
          if (existingFiles.has(f) || f.startsWith('.')) continue;
          const st = fs.statSync(path.join(stagingDir, f));
          const ft = Math.max(st.ctimeMs, st.mtimeMs, st.birthtimeMs || 0);
          if (ft >= clickTime - 500) {
            dlSession.confirmedStarted = true;
            console.log(`${stepPrefix} ✅ [启动确认] 暂存目录已出现下载文件 (${f})，确认下载已启动`);
            return { confirmed: true, reason: 'staging-file', popupActive: false };
          }
        }
      } catch {}
    }
  }

  return {
    confirmed: false,
    popupActive: false,
    retryableError: '点击下载后 12 秒内 Flow 网页无响应（未出现右侧下载框、下载事件或导出请求）'
  };
}

function resolveBrowserDownloadCandidateFile(
  rec: BrowserDownloadRecord,
  behaviorMode: 'allowAndName' | 'allow',
  stagingDir: string,
  existingFiles: Set<string>,
  allowDirScan: boolean,
  extFilter: (name: string) => boolean
): string | null {
  if (behaviorMode === 'allowAndName' && rec.guid) {
    const guidPath = path.join(stagingDir, rec.guid);
    const crPath = path.join(stagingDir, `${rec.guid}.crdownload`);
    if (fs.existsSync(guidPath) && !fs.existsSync(crPath)) {
      return rec.guid;
    }
  }
  if (rec.suggestedFilename && fs.existsSync(path.join(stagingDir, rec.suggestedFilename))) {
    return rec.suggestedFilename;
  }
  if (allowDirScan && fs.existsSync(stagingDir)) {
    const nowFiles = fs.readdirSync(stagingDir);
    let newestName: string | null = null;
    let newestMtime = 0;
    for (const f of nowFiles) {
      if (existingFiles.has(f) || f.startsWith('.') || /\.(crdownload|part|tmp)$/i.test(f)) continue;
      if (!extFilter(f)) continue;
      try {
        const st = fs.statSync(path.join(stagingDir, f));
        const mt = Math.max(st.ctimeMs, st.mtimeMs, st.birthtimeMs || 0);
        if (st.size > 0 && mt > newestMtime) {
          newestMtime = mt;
          newestName = f;
        }
      } catch {}
    }
    return newestName;
  }
  return null;
}

/**
 * 方案 A 综合等待器（并行无锁安全版）：
 * 同时监听按 frameId 隔离的 Browser.downloadProgress、GUID 精准落盘、严格校验后的导出直链、
 * 以及 Flow 右侧下载进度框的完整生命周期（失败秒报 / 消失 15 秒无落盘快失败）。
 */
async function waitForFlowDownloadOrDirectPull(
  client: any,
  registry: FlowMultiCardRegistryHandle,
  dlSession: ActiveDownloadCaptureSession,
  clickTime: number,
  stagingDir: string,
  userVideoDir: string,
  existingFiles: Set<string>,
  resolution: FlowDownloadResolution,
  stepPrefix: string,
  checkCancel?: () => void,
  options?: {
    baselinePopups?: string[];
    initialPopupActive?: boolean;
    allowFilesystemFallback?: () => boolean;
    onProgressLabel?: (label: string) => void;
  }
): Promise<{ files: string[]; retryableError?: string }> {
  const maxWaitSeconds = resolution === '4K' ? 600 : resolution === '1080p' ? 300 : 120;
  const attemptedDirectUrls = new Set<string>();
  const lastDirectPullError: string[] = [];
  const baselinePopups = options?.baselinePopups || [];
  let popupEverActive = Boolean(options?.initialPopupActive);
  let popupDisappearedAt = 0;

  const isVideoExt = (f: string) => /\.(mp4|webm|mov)$/i.test(f) || (resolution === '270p' && /\.gif$/i.test(f));

  for (let attempt = 1; attempt <= maxWaitSeconds; attempt++) {
    checkCancel?.();
    await new Promise(r => setTimeout(r, 1000));
    checkCancel?.();

    const browserRecords = Array.from(dlSession.browserDownloads.values());
    const anyBrowserInProgress = browserRecords.some(r => r.state === 'inProgress');
    const canScanDir = Boolean(options?.allowFilesystemFallback?.());

    // 1. 优先响应 Browser.downloadProgress === 'completed'（以及 allowAndName 下 GUID 文件已落盘）
    for (const rec of browserRecords) {
      const guidFileReady =
        dlSession.behaviorMode === 'allowAndName' &&
        Boolean(rec.guid) &&
        fs.existsSync(path.join(stagingDir, rec.guid)) &&
        !fs.existsSync(path.join(stagingDir, `${rec.guid}.crdownload`));
      if (rec.state === 'completed' || guidFileReady) {
        const candidateName = resolveBrowserDownloadCandidateFile(
          rec,
          dlSession.behaviorMode,
          stagingDir,
          existingFiles,
          canScanDir,
          isVideoExt
        );
        if (candidateName) {
          const moved = await moveCompletedDownloadFileToLibrary(candidateName, stagingDir, userVideoDir, resolution);
          if (moved) return { files: [moved] };
        }
      }
    }

    // 2. 浏览器取消/拦截了下载 -> 立即用该次下载事件自带的直链直接拉取
    const canceledWithUrl = browserRecords.find(r => r.state === 'canceled' && r.url && !attemptedDirectUrls.has(r.url));
    if (canceledWithUrl) {
      attemptedDirectUrls.add(canceledWithUrl.url);
      console.log(`${stepPrefix} 🚀 检测到浏览器下载被取消/拦截，改用直链直接拉取...`);
      try {
        const file = await downloadFlowMediaDirectly(client, canceledWithUrl.url, userVideoDir, resolution, checkCancel);
        return { files: [file] };
      } catch (err: any) {
        if (err?.message === 'CANCELLED') throw err;
        lastDirectPullError.push(err?.message || String(err));
        console.warn(`${stepPrefix} ⚠️ 取消事件直链拉取失败: ${err?.message || err}`);
      }
    }

    // 3. 仅在已确认下载启动的前提下，才使用严格过滤后的导出/超分直链兜底拉取（绝不拿历史预览流顶包）
    const now = Date.now();
    if (dlSession.confirmedStarted) {
      const readyCaptured = dlSession.capturedUrls.find(entry => {
        if (attemptedDirectUrls.has(entry.url)) return false;
        if (!anyBrowserInProgress) {
          return now - entry.capturedAt >= 4000 || browserRecords.some(r => r.state === 'canceled');
        }
        return false;
      });
      if (readyCaptured) {
        attemptedDirectUrls.add(readyCaptured.url);
        console.log(`${stepPrefix} 🚀 [方案A直链拉取] 已捕获 ${resolution} 导出直链 (${readyCaptured.source})，跳过浏览器下载器直接拉取...`);
        try {
          const file = await downloadFlowMediaDirectly(client, readyCaptured.url, userVideoDir, resolution, checkCancel);
          return { files: [file] };
        } catch (err: any) {
          if (err?.message === 'CANCELLED') throw err;
          lastDirectPullError.push(err?.message || String(err));
          console.warn(`${stepPrefix} ⚠️ 捕获直链拉取失败 (${readyCaptured.source}): ${err?.message || err}`);
        }
      }
    }

    // 4. 文件系统兜底扫描（仅在非 allowAndName 且当前无其他并发下载通道时启用，杜绝跨通道误领）
    if (canScanDir && fs.existsSync(stagingDir)) {
      try {
        const currentFiles = fs.readdirSync(stagingDir);
        let newestFile: string | null = null;
        let newestTime = 0;
        let hasTempDownload = false;

        for (const file of currentFiles) {
          if (existingFiles.has(file) || file.startsWith('.')) continue;
          if (
            file.endsWith('.crdownload') ||
            file.endsWith('.part') ||
            file.endsWith('.tmp') ||
            file.includes('.com.google.Chrome')
          ) {
            try {
              const st = fs.statSync(path.join(stagingDir, file));
              const ft = Math.max(st.ctimeMs, st.mtimeMs, st.birthtimeMs || 0);
              if (ft > clickTime - 60000) hasTempDownload = true;
            } catch {
              hasTempDownload = true;
            }
            continue;
          }
          if (!isVideoExt(file)) continue;
          try {
            const st = fs.statSync(path.join(stagingDir, file));
            if (st.size <= 0) continue;
            const ft = Math.max(st.ctimeMs, st.mtimeMs, st.birthtimeMs || 0);
            if (ft > newestTime) {
              newestTime = ft;
              newestFile = file;
            }
          } catch {}
        }

        if (!hasTempDownload && newestFile && newestTime >= clickTime - 1000) {
          const moved = await moveCompletedDownloadFileToLibrary(newestFile, stagingDir, userVideoDir, resolution);
          if (moved) return { files: [moved] };
        }
      } catch {}
    }

    // 5. 每 2 秒追踪 Flow 右侧下载进度框生命周期与接口错误，早发现早重试
    if (!anyBrowserInProgress && attempt >= 2 && attempt % 2 === 0) {
      if (dlSession.apiFailure) {
        return { files: [], retryableError: dlSession.apiFailure };
      }

      const popup = await registry.inspectDownloadPopup(baselinePopups);
      if (popup.failed) {
        return { files: [], retryableError: `Flow 右侧下载框提示失败: ${popup.text || '下载失败'}` };
      }
      if (popup.active) {
        popupEverActive = true;
        popupDisappearedAt = 0;
        if (popup.progressPercent !== null && options?.onProgressLabel) {
          options.onProgressLabel(`⬇️ Flow 导出 ${resolution} 中 (${popup.progressPercent}%)...`);
        }
      } else if (popupEverActive) {
        if (!popupDisappearedAt) {
          popupDisappearedAt = Date.now();
        }
        const hasPendingDirect = dlSession.capturedUrls.some(c => !attemptedDirectUrls.has(c.url));
        const hasAnyCrdownload =
          browserRecords.some(r => r.state === 'inProgress') ||
          (canScanDir &&
            fs.existsSync(stagingDir) &&
            fs.readdirSync(stagingDir).some(f => !existingFiles.has(f) && /\.(crdownload|part|tmp)$/i.test(f)));
        if (!hasPendingDirect && !hasAnyCrdownload && Date.now() - popupDisappearedAt >= 15_000) {
          return {
            files: [],
            retryableError: 'Flow 右侧下载进度框已消失超过 15 秒且未产生下载文件，判定云端导出静默中断'
          };
        }
      }

      const toast = await registry.readToast();
      if (toast && /(?:download.*fail|fail.*download|unable to (?:download|upscal|export)|something went wrong|try again|下载失败|无法下载|超分失败|导出失败|出了点问题)/i.test(toast)) {
        return { files: [], retryableError: `Flow 页面提示下载失败: ${toast}` };
      }
      // 如果浏览器曾发起下载但全部 canceled 且直链拉取也失败，直接进入下一次重试
      if (browserRecords.length > 0 && browserRecords.every(r => r.state === 'canceled') && dlSession.capturedUrls.every(c => attemptedDirectUrls.has(c.url))) {
        return {
          files: [],
          retryableError: `浏览器取消下载且直链拉取失败 (${lastDirectPullError.at(-1) || '未知错误'})`
        };
      }
    }
  }

  return {
    files: [],
    retryableError: lastDirectPullError.length > 0
      ? `等待 ${resolution} 下载超时，直链拉取错误: ${lastDirectPullError.at(-1)}`
      : `等待 ${resolution} 视频下载超时`
  };
}

async function moveCompletedImageDownloadToLibrary(
  sourceFile: string,
  systemDownloadsDir: string,
  userImageDir: string
): Promise<string | null> {
  if (!fs.existsSync(userImageDir)) {
    fs.mkdirSync(userImageDir, { recursive: true });
  }
  const oldPath = path.join(systemDownloadsDir, sourceFile);
  if (!fs.existsSync(oldPath)) return null;

  await new Promise(r => setTimeout(r, 700));
  if (!fs.existsSync(oldPath)) return null;

  const check = validateDownloadedImageFile(oldPath);
  if (!check.valid) {
    console.warn(`[FlowAI-生图下载] ⚠️ 忽略无效落盘图片 ${sourceFile}: ${check.reason}`);
    return null;
  }

  const targetFilename = `flow_image_${Date.now()}_${randomInt(100, 999)}${check.ext}`;
  const newPath = path.join(userImageDir, targetFilename);
  try {
    fs.renameSync(oldPath, newPath);
  } catch {
    fs.copyFileSync(oldPath, newPath);
    await fs.promises.rm(oldPath, { force: true }).catch(() => {});
  }
  console.log(`[FlowAI-生图下载] 📦 Flow 图片已移入本地图库: ${newPath}`);
  return targetFilename;
}

async function waitForFlowImageDownloadOrDirectPull(
  client: any,
  registry: FlowMultiCardRegistryHandle,
  dlSession: ActiveDownloadCaptureSession,
  clickTime: number,
  stagingDir: string,
  userImageDir: string,
  existingFiles: Set<string>,
  resolution: FlowImageDownloadResolution,
  stepPrefix: string,
  checkCancel?: () => void,
  options?: {
    baselinePopups?: string[];
    initialPopupActive?: boolean;
    allowFilesystemFallback?: () => boolean;
  }
): Promise<{ file: string | null; retryableError?: string }> {
  const maxWaitSeconds = resolution === '4K' ? 120 : resolution === '2K' ? 60 : 35;
  const attemptedDirectUrls = new Set<string>();
  const lastDirectPullError: string[] = [];
  const baselinePopups = options?.baselinePopups || [];
  let popupEverActive = Boolean(options?.initialPopupActive);
  let popupDisappearedAt = 0;

  const isImgExt = (f: string) => !f.startsWith('ref_') && /\.(png|jpe?g|webp)$/i.test(f);

  for (let attempt = 1; attempt <= maxWaitSeconds; attempt++) {
    checkCancel?.();
    await new Promise(r => setTimeout(r, 1000));
    checkCancel?.();

    const browserRecords = Array.from(dlSession.browserDownloads.values());
    const anyBrowserInProgress = browserRecords.some(r => r.state === 'inProgress');
    const canScanDir = Boolean(options?.allowFilesystemFallback?.());

    for (const rec of browserRecords) {
      const guidFileReady =
        dlSession.behaviorMode === 'allowAndName' &&
        Boolean(rec.guid) &&
        fs.existsSync(path.join(stagingDir, rec.guid)) &&
        !fs.existsSync(path.join(stagingDir, `${rec.guid}.crdownload`));
      if (rec.state === 'completed' || guidFileReady) {
        const candidateName = resolveBrowserDownloadCandidateFile(
          rec,
          dlSession.behaviorMode,
          stagingDir,
          existingFiles,
          canScanDir,
          isImgExt
        );
        if (candidateName) {
          const moved = await moveCompletedImageDownloadToLibrary(candidateName, stagingDir, userImageDir);
          if (moved) return { file: moved };
        }
      }
    }

    const canceledWithUrl = browserRecords.find(r => r.state === 'canceled' && r.url && !attemptedDirectUrls.has(r.url));
    if (canceledWithUrl) {
      attemptedDirectUrls.add(canceledWithUrl.url);
      try {
        const file = await downloadFlowImageDirectly(client, canceledWithUrl.url, userImageDir, checkCancel);
        return { file };
      } catch (err: any) {
        if (err?.message === 'CANCELLED') throw err;
        lastDirectPullError.push(err?.message || String(err));
      }
    }

    const now = Date.now();
    if (dlSession.confirmedStarted) {
      const readyCaptured = dlSession.capturedUrls.find(entry => {
        if (attemptedDirectUrls.has(entry.url)) return false;
        if (!anyBrowserInProgress) {
          return now - entry.capturedAt >= 3000 || browserRecords.some(r => r.state === 'canceled');
        }
        return false;
      });
      if (readyCaptured) {
        attemptedDirectUrls.add(readyCaptured.url);
        try {
          console.log(`${stepPrefix} 🚀 [生图直链拉取] 已捕获 ${resolution} 图片导出直链 (${readyCaptured.source})...`);
          const file = await downloadFlowImageDirectly(client, readyCaptured.url, userImageDir, checkCancel);
          return { file };
        } catch (err: any) {
          if (err?.message === 'CANCELLED') throw err;
          lastDirectPullError.push(err?.message || String(err));
        }
      }
    }

    if (canScanDir && fs.existsSync(stagingDir)) {
      try {
        const currentFiles = fs.readdirSync(stagingDir);
        let newestFile: string | null = null;
        let newestTime = 0;
        let hasTempDownload = false;

        for (const file of currentFiles) {
          if (existingFiles.has(file) || file.startsWith('.') || file.startsWith('ref_')) continue;
          if (file.endsWith('.crdownload') || file.endsWith('.part') || file.endsWith('.tmp') || file.includes('.com.google.Chrome')) {
            try {
              const st = fs.statSync(path.join(stagingDir, file));
              const ft = Math.max(st.ctimeMs, st.mtimeMs, st.birthtimeMs || 0);
              if (ft > clickTime - 60000) hasTempDownload = true;
            } catch {
              hasTempDownload = true;
            }
            continue;
          }
          if (!isImgExt(file)) continue;
          try {
            const st = fs.statSync(path.join(stagingDir, file));
            if (st.size <= 0) continue;
            const ft = Math.max(st.ctimeMs, st.mtimeMs, st.birthtimeMs || 0);
            if (ft > newestTime) {
              newestTime = ft;
              newestFile = file;
            }
          } catch {}
        }

        if (!hasTempDownload && newestFile && newestTime >= clickTime - 1000) {
          const moved = await moveCompletedImageDownloadToLibrary(newestFile, stagingDir, userImageDir);
          if (moved) return { file: moved };
        }
      } catch {}
    }

    if (!anyBrowserInProgress && attempt >= 2 && attempt % 2 === 0) {
      if (dlSession.apiFailure) {
        return { file: null, retryableError: dlSession.apiFailure };
      }
      const popup = await registry.inspectDownloadPopup(baselinePopups);
      if (popup.failed) {
        return { file: null, retryableError: `Flow 右侧下载框提示图片下载失败: ${popup.text || '下载失败'}` };
      }
      if (popup.active) {
        popupEverActive = true;
        popupDisappearedAt = 0;
      } else if (popupEverActive) {
        if (!popupDisappearedAt) popupDisappearedAt = Date.now();
        const hasPendingDirect = dlSession.capturedUrls.some(c => !attemptedDirectUrls.has(c.url));
        if (!hasPendingDirect && Date.now() - popupDisappearedAt >= 15_000) {
          return { file: null, retryableError: 'Flow 右侧图片下载框已消失超过 15 秒且未落盘' };
        }
      }
      const toast = await registry.readToast();
      if (toast && /(?:download.*fail|fail.*download|unable to (?:download|upscal|export)|something went wrong|try again|下载失败|无法下载|超分失败|导出失败)/i.test(toast)) {
        return { file: null, retryableError: `Flow 页面提示图片下载失败: ${toast}` };
      }
      if (browserRecords.length > 0 && browserRecords.every(r => r.state === 'canceled') && dlSession.capturedUrls.every(c => attemptedDirectUrls.has(c.url))) {
        return { file: null, retryableError: lastDirectPullError.at(-1) || '浏览器取消图片下载' };
      }
    }
  }

  return {
    file: null,
    retryableError: lastDirectPullError.at(-1) || `等待 ${resolution} 图片下载超时`
  };
}

/**
 * 批量执行 Flow 创作任务（支持生图 & 生视频，以及同项目 2～3 并发流水线）
 */
export async function executeAiVideoBatch(input: any, filename: string, userId?: string | number, worker?: WorkerFlowOptions) {
  const jobId = filename.replace('.json', '');
  const tasks = Array.isArray(input) ? input : (input?.tasks || []);
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return input;
  }

  const requestedConcurrency = normalizeFlowConcurrency(
    input?.flowConcurrency ?? input?.concurrency ?? input?.systemConfig?.flowVideoConcurrency
  );

  if (input.systemConfig) {
    tasks.forEach((t: any) => {
      if (!t.systemConfig) t.systemConfig = input.systemConfig;
    });
  }
  if (input.serverUrl) {
    tasks.forEach((t: any) => {
      if (!t.serverUrl) t.serverUrl = input.serverUrl;
    });
  }

  const preserveCompletedSubtasks = input?.preserveCompletedSubtasks === true;

  tasks.forEach((t: any) => {
    const existing = Array.isArray(t.downloadedFiles)
      ? t.downloadedFiles.filter((f: any) => typeof f === 'string' && f.trim().length > 0)
      : [];
    if (preserveCompletedSubtasks && existing.length > 0) {
      t.downloadedFiles = [...existing];
    } else {
      t.downloadedFiles = [];
    }
    delete t.status;
    delete t.lastErrorStage;
  });

  const workItems: Array<{
    tIdx: number;
    loopIdx: number;
    loopCount: number;
    task: any;
    mediaType: FlowMediaType;
    outputCount: number;
  }> = [];
  let totalLoops = 0;
  let completedLoops = 0;
  for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
    const task = tasks[tIdx];
    const mediaType: FlowMediaType = task.mediaType === 'image' ? 'image' : 'video';
    task.mediaType = mediaType;
    if (mediaType === 'image') {
      const targetCount = normalizeFlowImageOutputCount(task.count);
      task.count = targetCount;
      totalLoops += targetCount;
      const alreadyDoneCount = preserveCompletedSubtasks ? Math.min(targetCount, task.downloadedFiles.length) : 0;
      completedLoops += alreadyDoneCount;
      const remaining = targetCount - alreadyDoneCount;
      if (remaining > 0) {
        workItems.push({ tIdx, loopIdx: 0, loopCount: 1, task, mediaType: 'image', outputCount: remaining });
      }
    } else {
      const loopCount = Math.max(1, parseInt(task.count) || 1);
      totalLoops += loopCount;
      const alreadyDoneCount = preserveCompletedSubtasks ? Math.min(loopCount, task.downloadedFiles.length) : 0;
      completedLoops += alreadyDoneCount;
      for (let loopIdx = alreadyDoneCount; loopIdx < loopCount; loopIdx++) {
        workItems.push({ tIdx, loopIdx, loopCount, task, mediaType: 'video', outputCount: 1 });
      }
    }
  }

  const allTasksAreImage = tasks.every((t: any) => t.mediaType === 'image');
  const allTasksAreVideo = tasks.every((t: any) => t.mediaType !== 'image');
  const unitLabel = allTasksAreImage ? '张图片' : allTasksAreVideo ? '个视频' : '项 Flow 作品';

  let failedLoops = 0;
  let firstErrorMessage = '';
  let firstErrorStage: FlowExecutionStage = 'pre_submit';
  const taskFailedFlags = new Array<boolean>(tasks.length).fill(false);
  const slotProgressMap = new Map<string, { fraction: number; label: string }>();

  const publishJobProgress = (fallbackMessage?: string) => {
    let inFlightFraction = 0;
    const labels: string[] = [];
    for (const info of slotProgressMap.values()) {
      inFlightFraction += info.fraction;
      labels.push(info.label);
    }
    const effectiveCompleted = Math.min(totalLoops - 0.01, completedLoops + inFlightFraction);
    const activeCount = slotProgressMap.size;
    let message = fallbackMessage;
    if (!message) {
      if (activeCount > 1) {
        message = `🎬 并发执行中 (${activeCount}/${requestedConcurrency} 槽位 · 已完成 ${completedLoops}/${totalLoops}) ${labels[0] || ''}`.trim();
      } else if (activeCount === 1) {
        message = labels[0];
      } else {
        message = `✅ 已完成 ${completedLoops}/${totalLoops} ${unitLabel}生成`;
      }
    }
    aiVideoJobProgress.set(jobId, {
      completed: completedLoops >= totalLoops ? totalLoops : Math.max(0, effectiveCompleted),
      total: totalLoops,
      status: 'running',
      message
    });
  };

  if (workItems.length === 0) {
    tasks.forEach((t: any) => { t.status = 'completed'; });
    aiVideoJobProgress.set(jobId, {
      completed: totalLoops,
      total: totalLoops,
      status: 'completed',
      message: `✅ 已完成 ${completedLoops}/${totalLoops} ${unitLabel}生成`
    });
    return Array.isArray(input) ? tasks : { ...input, tasks };
  }

  aiVideoJobProgress.set(jobId, {
    completed: completedLoops,
    total: totalLoops,
    status: 'running',
    message: preserveCompletedSubtasks && completedLoops > 0
      ? `🔄 正在补跑剩余 ${workItems.length} 个未完成子任务（已保留 ${completedLoops}/${totalLoops} 条成品）...`
      : `🚀 正在初始化 Google Flow 创作引擎 (并发数: ${requestedConcurrency})...`
  });

  const checkCancel = () => {
    if (cancelledAiVideoJobs.has(jobId)) {
      throw new Error('CANCELLED');
    }
  };

  const port = worker ? FLOW_CHROME_PORT : 9222;
  const coordinator = getFlowCoordinator(port);
  let sessionAcquired = false;

  const config = await getAutomationConfig();
  const selfHeal = normalizeSelfHealConfig(input?.selfHealConfig || input?.systemConfig || config);
  const preferPoolFailover = input?.preferPoolFailover === true;
  const maxLocalRetries = preferPoolFailover
    ? Math.min(1, selfHeal.aiVideoMaxAutoRetries)
    : selfHeal.aiVideoMaxAutoRetries;

  try {
    try {
      await coordinator.acquireSession(worker);
      sessionAcquired = true;
    } catch (initErr: any) {
      const initMsg = initErr?.message || String(initErr);
      if (
        initMsg !== 'CANCELLED' &&
        !preferPoolFailover &&
        selfHeal.aiVideoAutoRestartBrowser &&
        selfHeal.aiVideoMaxAutoRetries > 0 &&
        classifyFlowError(initMsg).category === 'TRANSIENT'
      ) {
        publishJobProgress('🔄 浏览器连接异常，正在安全重启受控 Chrome 后重连...');
        const restartRes = await coordinator.drainAndRestartBrowser({
          reason: `初始化连接失败: ${initMsg}`,
          onStatus: (s) => publishJobProgress(s)
        });
        if (!restartRes.ok) {
          throw new Error(restartRes.error || initMsg);
        }
        await new Promise(r => setTimeout(r, 2500));
        await coordinator.acquireSession(worker);
        sessionAcquired = true;
      } else {
        throw initErr;
      }
    }

    const sysDir = worker?.downloadDirectory ||
      config.systemDownloadsDir ||
      (tasks[0]?.systemConfig && tasks[0].systemConfig.systemDownloadsDir) ||
      path.join(os.homedir(), 'Downloads');
    if (!fs.existsSync(sysDir)) fs.mkdirSync(sysDir, { recursive: true });

    const runWorkItem = async (item: {
      tIdx: number;
      loopIdx: number;
      loopCount: number;
      task: any;
      mediaType: FlowMediaType;
      outputCount: number;
    }) => {
      const { tIdx, loopIdx, loopCount, task, mediaType, outputCount } = item;
      const isImageItem = mediaType === 'image';
      const stepPrefix = isImageItem
        ? `[FLOW-IMG-${jobId}][Task-${tIdx + 1}][x${outputCount}]`
        : `[AI-VIDEO-${jobId}][Task-${tIdx + 1}][Loop-${loopIdx + 1}/${loopCount}]`;

      const videoAspectRatio: '16:9' | '9:16' = task.aspectRatio === '9:16' ? '9:16' : '16:9';
      const videoResolution: '360p' | '720p' = task.resolution === '360p' ? '360p' : '720p';
      const downloadResolution = getFlowDownloadResolution(task.downloadResolution);
      const duration = Math.max(3, Math.min(15, parseInt(task.duration) || 5));

      const imageAspectRatio = getFlowImageAspectRatio(task.aspectRatio);
      const imageThinkingLevel = getFlowImageThinkingLevel(task.thinkingLevel);
      const imageDownloadResolution = getFlowImageDownloadResolution(task.imageDownloadResolution);

      if (isImageItem) {
        task.aspectRatio = imageAspectRatio;
        task.thinkingLevel = imageThinkingLevel;
        task.imageDownloadResolution = imageDownloadResolution;
      } else {
        task.downloadResolution = downloadResolution;
      }

      let localAttempt = 0;
      let hasRetriedCloudGenFailure = false;
      let hasRecycledTabForUnusualActivity = false;
      let lastStage: FlowExecutionStage = 'pre_submit';

      while (true) {
        const slotId = `${jobId}_t${tIdx + 1}_${isImageItem ? 'img' : `l${loopIdx + 1}`}_a${localAttempt}_${randomUUID().slice(0, 6)}`;
        let releaseSlotSemaphore: (() => void) | null = null;
        let lane: FlowTabLane | null = null;
        let registry: FlowMultiCardRegistryHandle | null = null;
        let claimedInRegistry = false;
        let stage: FlowExecutionStage = 'pre_submit';

        try {
          checkCancel();
          await coordinator.waitUntilNotDraining(checkCancel);
          releaseSlotSemaphore = await coordinator.slotSemaphore.acquire(() => requestedConcurrency, checkCancel);
          if (coordinator.drainingForRestart) {
            releaseSlotSemaphore();
            releaseSlotSemaphore = null;
            await coordinator.waitUntilNotDraining(checkCancel);
            releaseSlotSemaphore = await coordinator.slotSemaphore.acquire(() => requestedConcurrency, checkCancel);
          }

          coordinator.registerActiveSlot(slotId);
          slotProgressMap.set(slotId, {
            fraction: 0.03 * outputCount,
            label: localAttempt > 0 ? `🔄 第 ${localAttempt}/${maxLocalRetries} 次自愈重试，分配独立标签页...` : `分配独立标签页并排队提交...`
          });
          publishJobProgress();

          lane = await coordinator.acquireLane(slotId, worker);
          const liveClient = lane.client;
          const { Page, Runtime, Input, Emulation } = liveClient;

          // ===== 阶段 1A：各独立标签页并行准备（进项目、配参数、上传参考图互不阻塞） =====
          let immediateFailure: string | null = null;
          checkCancel();
          if (isImageItem) {
            console.log(`\n${stepPrefix}[${lane!.projectName}] 🖼️ 开始准备 Flow 生图 (独立标签页 ${lane!.laneIndex + 1}/${requestedConcurrency}, 尝试 ${localAttempt + 1}/${maxLocalRetries + 1}): "${task.prompt}" (${imageAspectRatio}, 思考:${imageThinkingLevel}, x${outputCount}, 下载:${imageDownloadResolution})`);
          } else {
            console.log(`\n${stepPrefix}[${lane!.projectName}] 🎬 开始准备 AI 视频 (独立标签页 ${lane!.laneIndex + 1}/${requestedConcurrency}, 尝试 ${localAttempt + 1}/${maxLocalRetries + 1}): "${task.prompt}" (${videoAspectRatio}, ${videoResolution}, ${duration}s)`);
          }

          // 单任务或当前无其他标签抢前台时直接切到前台，避免停留在 /pool-enroll 等非 Flow 标签页；
          // 多标签并发准备阶段仅在后台临时开启焦点仿真，点生成前会强制关闭并切至前台。
          const isSingleActiveTab = coordinator.activeSlotsCount <= 1;
          await ensureFlowWindowVisible(liveClient, lane!.targetId, { activateTab: isSingleActiveTab });
          if (isSingleActiveTab) {
            await coordinator.releaseFocusEmulation(lane!);
            try { await Page.bringToFront(); } catch {}
          } else {
            await coordinator.acquireFocusEmulation(lane!);
          }

          try {
            slotProgressMap.set(slotId, { fraction: 0.06 * outputCount, label: `🌐 正在进入 Flow ${lane!.projectName} 项目...` });
            publishJobProgress();

            if (worker) await checkFlowVerification(Runtime);

            const verifiedUrl = await ensureInArchiveWorkspace(
              Page,
              Runtime,
              Input,
              checkCancel,
              lane!.projectName,
              coordinator.getKnownProjectUrl(lane!.laneIndex),
              {
                projectCreateLock: coordinator.projectCreateLock,
                laneWarmupLock: coordinator.laneWarmupLock,
                alreadyNavigatingUrl: lane!.initialOpenedUrl || null,
                onBeforeForegroundWait: async () => {
                  // 冷启动标签页在短锁内轮流切到前台全速加载，并错开 1.5~2s 避免并发标签同时打爆 CPU/代理
                  await coordinator.waitColdWarmupStagger(checkCancel);
                  await coordinator.releaseFocusEmulation(lane!);
                  await ensureFlowWindowVisible(liveClient, lane!.targetId, { activateTab: true });
                  try { await Page.bringToFront(); } catch {}
                },
                onAfterForegroundWait: async () => {
                  if (coordinator.activeSlotsCount > 1) {
                    await coordinator.acquireFocusEmulation(lane!);
                  }
                },
                onProjectUrlDiscovered: (url) => coordinator.setKnownProjectUrl(lane!.laneIndex, url),
                onKnownUrlInvalid: () => coordinator.clearKnownProjectUrl(lane!.laneIndex)
              }
            );
            lane!.initialOpenedUrl = null;
            if (verifiedUrl) {
              coordinator.setKnownProjectUrl(lane!.laneIndex, verifiedUrl);
            }

            registry = await coordinator.ensureLaneRegistry(lane!);

            if (isImageItem) {
              slotProgressMap.set(slotId, {
                fraction: 0.14 * outputCount,
                label: `⚙️ 配置生图参数 (${imageAspectRatio} · x${outputCount})...`
              });
              publishJobProgress();
              await configureFlowImageSettings(
                Runtime,
                Input,
                { aspectRatio: imageAspectRatio, thinkingLevel: imageThinkingLevel, outputCount },
                checkCancel
              );
            } else {
              slotProgressMap.set(slotId, {
                fraction: 0.14,
                label: `⚙️ 配置参数 (${videoAspectRatio} · ${videoResolution} · ${duration}秒)...`
              });
              publishJobProgress();
              await configureFlowVideoSettings(
                Runtime,
                Input,
                { aspectRatio: videoAspectRatio, resolution: videoResolution, duration },
                checkCancel
              );
            }

            await clearPromptBox(Runtime, Input);

            if (task.images && task.images.length > 0) {
              slotProgressMap.set(slotId, { fraction: 0.22 * outputCount, label: `🖼️ 上传 ${task.images.length} 张参考图...` });
              publishJobProgress();
              if (!isSingleActiveTab) {
                await coordinator.acquireFocusEmulation(lane!);
              }
              await uploadReferenceImagesToFlow(Emulation, Runtime, task.images, task.serverUrl, checkCancel, worker, false);
            }
          } finally {
            // 准备与上传结束后立即关闭焦点仿真，杜绝 hidden+hasFocus 矛盾态触发 reCAPTCHA Enterprise 风控
            await coordinator.releaseFocusEmulation(lane!);
          }

          // ===== 阶段 1B：极短前台拟人化提交（仅 2~3 秒，错峰 2.5~4.5 秒，保证真实前台可见 + 平滑轨迹点击） =====
          slotProgressMap.set(slotId, { fraction: 0.30 * outputCount, label: `📋 粘贴提示词并提交...` });
          publishJobProgress();

          let apiCaptureStarted = false;
          try {
            await coordinator.submitClickLock.runExclusive(async () => {
              checkCancel();
              await coordinator.waitSubmitStagger(checkCancel);
              await coordinator.releaseFocusEmulation(lane!);
              await ensureFlowWindowVisible(liveClient, lane!.targetId, { activateTab: true });
              try { await Page.bringToFront(); } catch {}
              // 提交前先将项目作品列表归顶，避免页面此前被滚到最下方导致新卡片被虚拟滚动遮挡或延迟挂载
              const topScrollRes = await registry!.scrollProjectGridToTop().catch(() => ({ scrolledCount: 0 }));
              await new Promise(r => setTimeout(r, topScrollRes.scrolledCount > 0 ? randomInt(260, 420) : randomInt(200, 360)));

              const editorRectRes = await Runtime.evaluate({
                expression: `(() => {
                  const el = document.querySelector('.ProseMirror[role="textbox"]');
                  if (!el) return null;
                  const r = el.getBoundingClientRect();
                  return { x: r.left + Math.min(80, r.width / 3), y: r.top + r.height / 2, width: Math.min(120, r.width / 2), height: r.height };
                })()`,
                returnByValue: true
              });

              if (!editorRectRes.result?.value) {
                throw new Error('找不到 Flow 提示词输入框 (.ProseMirror)');
              }

              await click(Input, editorRectRes.result.value);
              await new Promise(r => setTimeout(r, randomInt(120, 240)));
              if (task.prompt) await Input.insertText({ text: task.prompt });
              await new Promise(r => setTimeout(r, randomInt(650, 1100)));

              const genBtnRes = await Runtime.evaluate({
                expression: `(() => {
                  const btn = document.querySelector('button.generate-icon-button');
                  if (!btn) return null;
                  const isDisabled = btn.disabled || btn.classList.contains('mat-mdc-button-disabled');
                  const r = btn.getBoundingClientRect();
                  return {
                    disabled: isDisabled,
                    rect: { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }
                  };
                })()`,
                returnByValue: true
              });

              if (!genBtnRes.result?.value || genBtnRes.result.value.disabled) {
                throw new Error('开始生成按钮 (.generate-icon-button) 处于不可点击状态');
              }

              // 独立标签页内仅当前 1 个任务：此时 beginSubmission 会自动把历史卡和刚上传的参考图全部封存进 baseline
              await registry!.beginSubmission(slotId, mediaType, outputCount);
              coordinator.startApiCapture(lane!, slotId);
              apiCaptureStarted = true;
              await click(Input, genBtnRes.result.value.rect);
              coordinator.markGenerateClickCompleted();
              console.log(`${stepPrefix}[${lane!.projectName}] 🚀 已在前台拟人化点击生成，等待新任务卡片出现并绑定槽位...`);
              // 短暂留前台让 reCAPTCHA Enterprise 完成可见态令牌签发后立即让出前台
              await new Promise(r => setTimeout(r, randomInt(380, 620)));
            }, checkCancel);

            // ===== 阶段 1C：无锁后台并行等待新卡片出现并绑定 =====
            let lastToastError: string | null = null;
            for (let waitSpawn = 0; waitSpawn < 36; waitSpawn++) {
              checkCancel();
              await new Promise(r => setTimeout(r, 500));
              const tokens = coordinator.getCapturedTokens(lane!, slotId);
              const allowPartial = isImageItem && outputCount > 1 && waitSpawn >= 24;
              const claim = await registry!.claimNewCard(slotId, tokens, mediaType, outputCount, allowPartial);
              if (claim.toastError) lastToastError = claim.toastError;
              if (claim.claimed) {
                claimedInRegistry = true;
                immediateFailure = claim.immediateFailure || null;
                console.log(`${stepPrefix}[${lane!.projectName}] 📌 已锁定专属${isImageItem ? `图片卡片 (${claim.claimedCount || 1}/${outputCount})` : '视频卡片'} (${slotId})`);
                break;
              }
            }
            if (!claimedInRegistry) {
              await registry!.cancelSubmission(slotId);
              throw new Error(
                lastToastError
                  ? `Flow 拒绝或未能创建生成卡片：${lastToastError}`
                  : '点击生成后未检测到新的 Flow 任务卡片（请检查页面状态或并发占用）'
              );
            }
          } finally {
            if (apiCaptureStarted) {
              coordinator.stopApiCapture(lane!, slotId);
            }
          }

          await new Promise(r => setTimeout(r, randomInt(350, 700)));

          stage = 'generating';
          lastStage = 'generating';

          if (immediateFailure) {
            throw new Error(`Flow 生成失败：${immediateFailure}`);
          }

          // ===== 阶段 2：无锁后台并发轮询各自独立标签页内的唯一专属卡片 =====
          slotProgressMap.set(slotId, {
            fraction: 0.38 * outputCount,
            label: isImageItem ? `🖼️ Flow 生图中...` : `🎬 云端渲染中...`
          });
          publishJobProgress();

          const pollIntervalMs = isImageItem ? 3000 : 4000;
          const maxPollAttempts = isImageItem ? 80 : 120; // 图片最多 4 分钟，视频最多 8 分钟
          let cardReady = false;
          let consecutivePollErrors = 0;

          for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
            checkCancel();
            await new Promise(r => setTimeout(r, pollIntervalMs));
            checkCancel();

            const miniProgress = Math.min(0.85, 0.38 + (attempt / maxPollAttempts) * 0.47);
            slotProgressMap.set(slotId, {
              fraction: miniProgress * outputCount,
              label: isImageItem
                ? `🖼️ 生图中 [${attempt * 3}s]`
                : `🎬 渲染中 [${attempt * 4}s]`
            });
            publishJobProgress();

            let detected: { status: 'ready' | 'waiting' | 'failed'; failure?: string };
            try {
              detected = await registry!.inspectSlot(slotId);
              consecutivePollErrors = 0;
            } catch (pollErr: any) {
              consecutivePollErrors++;
              const pollMsg = pollErr?.message || String(pollErr);
              console.warn(`${stepPrefix}[${lane!.projectName}] ⚠️ 渲染轮询瞬态异常 (${consecutivePollErrors}/3): ${pollMsg}`);
              if (consecutivePollErrors >= 3) {
                throw new Error(`渲染轮询与浏览器连接中断（为避免重复扣积分，已停止重复提交）: ${pollMsg}`);
              }
              await coordinator.ensureLaneLiveClient(lane!, worker).catch(() => {});
              continue;
            }

            if (detected.status === 'failed') {
              throw new Error(`Flow 生成失败：${detected.failure}`);
            }
            if (detected.status === 'ready') {
              cardReady = true;
              console.log(`${stepPrefix} ✅ 专属卡片渲染就绪 (${slotId})，准备进入串行下载通道...`);
              break;
            }
          }

          if (!cardReady) {
            throw new Error(isImageItem ? '等待 Flow 生图超时（4 分钟内未完成）' : '等待 Flow 视频渲染超时（8 分钟内未完成）');
          }

          // 卡片刚从“生成中”切到“就绪”时留 1.5 秒前端导出元数据稳定缓冲，避免刚渲染完点下载按钮点空
          await new Promise(r => setTimeout(r, 1500));
          checkCancel();

          // ===== 阶段 3 & 4：串行下载落盘 & 写入图库/视频库 =====
          stage = 'downloading';
          lastStage = 'downloading';
          const client = liveClient;
          const targetUserId = userId || task.userId || 1;

          const dlStagingDir = path.join(sysDir, '.flow_dl_staging');
          if (!fs.existsSync(dlStagingDir)) fs.mkdirSync(dlStagingDir, { recursive: true });

          if (isImageItem) {
            const userImageDir = path.join(downloadDir, String(targetUserId));
            if (!fs.existsSync(userImageDir)) fs.mkdirSync(userImageDir, { recursive: true });
            const movedImages: string[] = [];

            const cardsInfo = await registry!.getSlotImageCardsInfo(slotId);
            if (cardsInfo.status !== 'ready' || !Array.isArray(cardsInfo.cards) || cardsInfo.cards.length === 0) {
              throw new Error(cardsInfo.failure || '未能读取已生成的 Flow 图片卡片');
            }
            const readyCards = cardsInfo.cards.filter(c => c.ready);
            if (readyCards.length === 0) {
              throw new Error(cardsInfo.cards[0]?.failure || 'Flow 图片卡片均未就绪');
            }

            for (let cIdx = 0; cIdx < readyCards.length; cIdx++) {
              checkCancel();
              const cardInfo = readyCards[cIdx];
              let savedFile: string | null = null;
              slotProgressMap.set(slotId, {
                fraction: (0.86 + (cIdx / Math.max(1, readyCards.length)) * 0.12) * outputCount,
                label: `⬇️ 下载图片 (${cIdx + 1}/${readyCards.length} · ${imageDownloadResolution})...`
              });
              publishJobProgress();

              // 1. 短锁切前台点击菜单 + 12 秒右侧下载框确认，确认接单后立刻释放短锁并行等待落盘
              for (let imgRetry = 1; imgRetry <= 2 && !savedFile; imgRetry++) {
                checkCancel();
                if (imgRetry > 1) {
                  await new Promise(r => setTimeout(r, 1200));
                }

                let dlSession: ActiveDownloadCaptureSession | null = null;
                let clickTime = Date.now();
                let existingDownloads = new Set<string>();
                let baselinePopups: string[] = [];
                let startupConfirmed = false;
                let startupPopupActive = false;
                let startupError = '';

                try {
                  await coordinator.downloadDirLock.runExclusive(async () => {
                    checkCancel();
                    await coordinator.releaseFocusEmulation(lane!);
                    const behaviorMode = await coordinator.setDownloadBehavior(lane!, dlStagingDir);
                    const preClickUrls = await registry!.listAllImageUrls();
                    const ownership = await registry!.getSlotOwnershipSignature(slotId);
                    baselinePopups = await registry!.snapshotDownloadPopups();
                    dlSession = coordinator.startDownloadCapture(lane!, imageDownloadResolution, preClickUrls, 'image', {
                      slotId,
                      ownKeys: ownership.ownKeys,
                      otherKeys: ownership.otherKeys,
                      behaviorMode
                    });

                    await ensureFlowWindowVisible(liveClient, lane!.targetId, { activateTab: true });
                    try { await Page.bringToFront(); } catch {}
                    const imgTopScroll = await registry!.scrollProjectGridToTop().catch(() => ({ scrolledCount: 0 }));
                    await new Promise(r => setTimeout(r, imgTopScroll.scrolledCount > 0 ? 320 : 180));
                    if (worker) await checkFlowVerification(Runtime);

                    let menuTriggered = false;
                    for (let menuAttempt = 1; menuAttempt <= 4 && !menuTriggered; menuAttempt++) {
                      checkCancel();
                      if (menuAttempt >= 2) {
                        await ensureFlowWindowVisible(liveClient, lane!.targetId, { activateTab: true });
                        try { await Page.bringToFront(); } catch {}
                        await registry!.scrollProjectGridToTop().catch(() => {});
                        await new Promise(r => setTimeout(r, 260));
                      }
                      await closeOverlayIfPresent(Runtime, Input);
                      let located = await registry!.locateSlotImageCard(slotId, cardInfo.index);
                      if (located.status !== 'ready' || !located.tileRect) {
                        await new Promise(r => setTimeout(r, 600));
                        continue;
                      }
                      if (located.moved || located.occluded) {
                        await new Promise(r => setTimeout(r, 260));
                        const settled = await registry!.locateSlotImageCard(slotId, cardInfo.index);
                        if (settled.status === 'ready' && settled.tileRect) {
                          located = settled;
                        }
                      }
                      await moveTo(Input, located.tileRect);
                      await new Promise(r => setTimeout(r, 450));
                      checkCancel();

                      let menuRect = await registry!.getSlotImageCardMenuRect(slotId, cardInfo.index);
                      if (!menuRect) {
                        await registry!.revealSlotHotbar(slotId, cardInfo.index);
                        await new Promise(r => setTimeout(r, 260));
                        menuRect = await registry!.getSlotImageCardMenuRect(slotId, cardInfo.index);
                      }
                      let menuOpened = false;
                      if (menuRect) {
                        await clickMenuTarget(Input, menuRect, { corridorFirst: false });
                        menuOpened = true;
                      } else {
                        menuOpened = await registry!.openSlotImageCardMenu(slotId, cardInfo.index);
                      }
                      if (!menuOpened) {
                        await new Promise(r => setTimeout(r, 500));
                        continue;
                      }

                      await new Promise(r => setTimeout(r, 550));
                      const dlMenuItemRes = await Runtime.evaluate({
                        expression: `(() => {
                          const items = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item'));
                          const dlItem = items.find(el => {
                            const txt = [el.innerText, el.getAttribute('aria-label')].filter(Boolean).join(' ').toLowerCase();
                            return (txt.includes('download') || txt.includes('下载') || txt.includes('下載')) &&
                              el.checkVisibility?.({ visibilityProperty: true }) !== false &&
                              !el.matches(':disabled, [aria-disabled="true"]') && el.getBoundingClientRect().width > 0;
                          });
                          if (!dlItem) return null;
                          const r = dlItem.getBoundingClientRect();
                          return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
                        })()`,
                        returnByValue: true
                      });

                      if (dlMenuItemRes.result?.value) {
                        existingDownloads = new Set(await fs.promises.readdir(dlStagingDir));
                        baselinePopups = await registry!.snapshotDownloadPopups();
                        clickTime = Date.now();
                        await openFlowDownloadSubmenu(Runtime, Input, dlMenuItemRes.result.value, 'image', checkCancel);
                        const optRes = await activateFlowImageDownloadOption(Runtime, Input, imageDownloadResolution, checkCancel);
                        if (optRes.triggered) {
                          console.log(`${stepPrefix}[${lane!.projectName}] 已触发第 ${cIdx + 1} 张图片 ${imageDownloadResolution} 下载：${optRes.label.replace(/\s+/g, ' ')}`);
                          menuTriggered = true;
                        } else {
                          if (optRes.missedClick) {
                            console.warn(`${stepPrefix}[${lane!.projectName}] ⚠️ 图片下载项点击未命中按钮（${optRes.label.replace(/\s+/g, ' ')}），立即重开菜单补点 (尝试 ${menuAttempt}/4)`);
                          }
                          await closeOverlayIfPresent(Runtime, Input);
                        }
                      } else {
                        await closeOverlayIfPresent(Runtime, Input);
                      }
                    }

                    if (menuTriggered && dlSession) {
                      const gate = await waitForFlowDownloadStartupConfirmation(
                        registry!,
                        dlSession,
                        baselinePopups,
                        clickTime,
                        dlStagingDir,
                        existingDownloads,
                        () => dlSession!.behaviorMode !== 'allowAndName' && coordinator.getActiveDownloadLaneCount() <= 1,
                        stepPrefix,
                        checkCancel,
                        12_000
                      );
                      startupConfirmed = gate.confirmed;
                      startupPopupActive = gate.popupActive;
                      startupError = gate.retryableError || '';
                    } else {
                      startupError = '未能打开图片下载菜单';
                    }
                  }, checkCancel);

                  if (!startupConfirmed || !dlSession) {
                    console.warn(`${stepPrefix} ⚠️ 第 ${cIdx + 1} 张图片第 ${imgRetry} 次点击未获页面响应 (${startupError || '无响应'})`);
                    continue;
                  }

                  // 短锁已释放，无锁并行等待图片下载落盘
                  const activeImgSession: ActiveDownloadCaptureSession = dlSession;
                  const dlOutcome = await waitForFlowImageDownloadOrDirectPull(
                    client,
                    registry!,
                    activeImgSession,
                    clickTime,
                    dlStagingDir,
                    userImageDir,
                    existingDownloads,
                    imageDownloadResolution,
                    stepPrefix,
                    checkCancel,
                    {
                      baselinePopups,
                      initialPopupActive: startupPopupActive,
                      allowFilesystemFallback: () =>
                        activeImgSession.behaviorMode !== 'allowAndName' && coordinator.getActiveDownloadLaneCount() <= 1
                    }
                  );
                  if (dlOutcome.file) {
                    savedFile = dlOutcome.file;
                  } else if (dlOutcome.retryableError) {
                    console.warn(`${stepPrefix} ⚠️ 第 ${cIdx + 1} 张图片菜单下载未落盘 (${dlOutcome.retryableError})`);
                  }
                } finally {
                  if (dlSession) coordinator.stopDownloadCapture(lane!, dlSession);
                }
              }

              // 2. 降级直链拉取本槽位已绑定的卡片 img[src] 原图
              if (!savedFile) {
                const freshCardsInfo = await registry!.getSlotImageCardsInfo(slotId);
                const freshCard = freshCardsInfo.cards?.find(c => c.index === cardInfo.index) || cardInfo;
                const candidateUrls = freshCard.imageUrls || [];
                for (const imgUrl of candidateUrls) {
                  try {
                    savedFile = await downloadFlowImageDirectly(client, imgUrl, userImageDir, checkCancel);
                    break;
                  } catch (directErr: any) {
                    if (directErr?.message === 'CANCELLED') throw directErr;
                    console.warn(`${stepPrefix} ⚠️ 第 ${cIdx + 1} 张图片直链拉取失败: ${directErr?.message || directErr}`);
                  }
                }
              }

              if (savedFile) {
                movedImages.push(savedFile);
              }
            }

            if (movedImages.length === 0) {
              throw new Error(`未能下载任何 Flow 生成的图片（目标清晰度 ${imageDownloadResolution}）`);
            }

            for (const imgFile of movedImages) {
              const relativePath = `${targetUserId}/${imgFile}`.replace(/\\/g, '/');
              task.downloadedFiles.push(relativePath);
              if (worker) {
                await worker.onVideo(relativePath, tIdx, 'image');
              } else {
                try {
                  db.prepare('INSERT OR IGNORE INTO assets (user_id, job_id, type, file_path) VALUES (?, ?, ?, ?)').run(
                    targetUserId, jobId, 'image', relativePath
                  );
                } catch (dbErr: any) {
                  console.warn(`${stepPrefix} 写入图片 assets 表警告: ${dbErr.message}`);
                }
              }
            }

            completedLoops += movedImages.length;
            slotProgressMap.delete(slotId);
            publishJobProgress();
            return;
          }

          // --- 视频下载通道 ---
          const userVideoDir = path.join(videoDownloadDir, String(targetUserId));
          const userThumbDir = path.join(videoThumbDir, String(targetUserId));

          let movedVideos: string[] = [];

          // 720p 原片直链拉取完全不经过浏览器公共下载目录，直接全并发下载，零排队！
          if (downloadResolution === '720p') {
            try {
              const fastScroll = await registry!.scrollProjectGridToTop().catch(() => ({ scrolledCount: 0 }));
              if (fastScroll.scrolledCount > 0) {
                await new Promise(r => setTimeout(r, 260));
              }
              let mediaInfo = await registry!.getSlotMediaInfo(slotId);
              if (mediaInfo.status === 'ready' && (!mediaInfo.videoUrls || mediaInfo.videoUrls.length === 0) && mediaInfo.tileRect) {
                if (mediaInfo.moved) {
                  await new Promise(r => setTimeout(r, 240));
                  mediaInfo = await registry!.getSlotMediaInfo(slotId);
                }
                if (mediaInfo.tileRect) {
                  await moveTo(Input, mediaInfo.tileRect);
                  await new Promise(r => setTimeout(r, 700));
                  mediaInfo = await registry!.getSlotMediaInfo(slotId);
                }
              }

              if (mediaInfo.status === 'ready' && mediaInfo.videoUrls && mediaInfo.videoUrls.length > 0) {
                slotProgressMap.set(slotId, { fraction: 0.90, label: `⚡ 直链拉取 720p 原片...` });
                publishJobProgress();
                for (const directUrl of mediaInfo.videoUrls) {
                  try {
                    console.log(`${stepPrefix}[${lane!.projectName}] ⚡ [方案A] 720p 跳过下载菜单，并行直接拉取视频直链...`);
                    const directFile = await downloadFlowMediaDirectly(client, directUrl, userVideoDir, '720p', checkCancel);
                    movedVideos = [directFile];
                    break;
                  } catch (directErr: any) {
                    if (directErr?.message === 'CANCELLED') throw directErr;
                    console.warn(`${stepPrefix} ⚠️ 720p 直链拉取失败，将自动降级菜单下载: ${directErr?.message || directErr}`);
                  }
                }
              }
            } catch (fastPathErr: any) {
              if (fastPathErr?.message === 'CANCELLED') throw fastPathErr;
              console.warn(`${stepPrefix} ⚠️ 720p 快速直链通道异常，降级菜单下载: ${fastPathErr?.message || fastPathErr}`);
            }
          }

          if (movedVideos.length === 0) {
            let lastDownloadError = '';
            // 最多 3 次快速重试：每次仅在“点击菜单 + 12 秒右侧下载框启动确认”期间加短锁，确认接单后立刻放锁并行等待超分落盘
            for (let dlRetry = 1; dlRetry <= 3 && movedVideos.length === 0; dlRetry++) {
              checkCancel();
              if (dlRetry > 1) {
                console.log(`${stepPrefix} 🔄 第 ${dlRetry}/3 次重试 ${downloadResolution} 下载...`);
                await new Promise(r => setTimeout(r, 1500));
              }

              let dlSession: ActiveDownloadCaptureSession | null = null;
              let clickTime = Date.now();
              let existingDownloads = new Set<string>();
              let baselinePopups: string[] = [];
              let startupConfirmed = false;
              let startupPopupActive = false;
              let startupError = '';

              try {
                await coordinator.downloadDirLock.runExclusive(async () => {
                  checkCancel();
                  await coordinator.releaseFocusEmulation(lane!);
                  const behaviorMode = await coordinator.setDownloadBehavior(lane!, dlStagingDir);
                  await new Promise(r => setTimeout(r, 150));

                  const preClickUrls = await registry!.listAllVideoUrls();
                  const ownership = await registry!.getSlotOwnershipSignature(slotId);
                  baselinePopups = await registry!.snapshotDownloadPopups();
                  dlSession = coordinator.startDownloadCapture(lane!, downloadResolution, preClickUrls, 'video', {
                    slotId,
                    ownKeys: ownership.ownKeys,
                    otherKeys: ownership.otherKeys,
                    behaviorMode
                  });

                  await ensureFlowWindowVisible(liveClient, lane!.targetId, { activateTab: true });
                  try { await Page.bringToFront(); } catch {}
                  const vidTopScroll = await registry!.scrollProjectGridToTop().catch(() => ({ scrolledCount: 0 }));
                  await new Promise(r => setTimeout(r, vidTopScroll.scrolledCount > 0 ? 320 : 180));
                  if (worker) await checkFlowVerification(Runtime);

                  let downloadTriggered = false;
                  for (let menuAttempt = 1; menuAttempt <= 4 && !downloadTriggered; menuAttempt++) {
                    checkCancel();
                    if (menuAttempt >= 2) {
                      await ensureFlowWindowVisible(liveClient, lane!.targetId, { activateTab: true });
                      try { await Page.bringToFront(); } catch {}
                      await registry!.scrollProjectGridToTop().catch(() => {});
                      await new Promise(r => setTimeout(r, 260));
                    }
                    await closeOverlayIfPresent(Runtime, Input);

                    let located = await registry!.locateSlot(slotId);
                    if (located.status === 'failed') {
                      throw new Error(`Flow 生成失败：${located.failure}`);
                    }
                    if (located.status !== 'ready' || !located.tileRect) {
                      await new Promise(r => setTimeout(r, 1000));
                      continue;
                    }
                    // 滚动后等待浏览器完成布局重排，再重新读取校准后的安全可视区坐标
                    if (located.moved || located.occluded) {
                      await new Promise(r => setTimeout(r, 260));
                      const settled = await registry!.locateSlot(slotId);
                      if (settled.status === 'ready' && settled.tileRect) {
                        located = settled;
                      }
                    }

                    await moveTo(Input, located.tileRect);
                    await new Promise(r => setTimeout(r, 500));
                    checkCancel();

                    let menuRect = await registry!.getSlotMenuRect(slotId);
                    if (!menuRect) {
                      await registry!.revealSlotHotbar(slotId);
                      await new Promise(r => setTimeout(r, 260));
                      menuRect = await registry!.getSlotMenuRect(slotId);
                    }
                    let menuOpened = false;
                    if (menuRect) {
                      await clickMenuTarget(Input, menuRect, { corridorFirst: false });
                      menuOpened = true;
                    } else {
                      menuOpened = await registry!.openSlotMenu(slotId);
                    }
                    if (!menuOpened) {
                      await new Promise(r => setTimeout(r, 700));
                      continue;
                    }

                    slotProgressMap.set(slotId, { fraction: 0.89, label: `⬇️ 打开下载菜单...` });
                    publishJobProgress();
                    await new Promise(r => setTimeout(r, 550));

                    const dlMenuItemRes = await Runtime.evaluate({
                      expression: `(() => {
                        const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
                        const dlItem = items.find(el => {
                          const txt = [el.innerText, el.getAttribute('aria-label')].filter(Boolean).join(' ').toLowerCase();
                          return (txt.includes('download') || txt.includes('下载') || txt.includes('下載')) &&
                            el.checkVisibility?.({ visibilityProperty: true }) !== false &&
                            !el.matches(':disabled, [aria-disabled="true"]') && el.getBoundingClientRect().width > 0;
                        });
                        if (!dlItem) return null;
                        const r = dlItem.getBoundingClientRect();
                        return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
                      })()`,
                      returnByValue: true
                    });

                    if (dlMenuItemRes.result?.value) {
                      existingDownloads = new Set(await fs.promises.readdir(dlStagingDir));
                      baselinePopups = await registry!.snapshotDownloadPopups();
                      clickTime = Date.now();
                      await openFlowDownloadSubmenu(Runtime, Input, dlMenuItemRes.result.value, 'video', checkCancel);
                      const optRes = await activateFlowDownloadOption(Runtime, Input, downloadResolution, checkCancel);
                      if (optRes.triggered) {
                        console.log(`${stepPrefix}[${lane!.projectName}] 已点击 ${downloadResolution} 下载项：${optRes.label.replace(/\s+/g, ' ')}`);
                        downloadTriggered = true;
                      } else {
                        if (optRes.missedClick) {
                          console.warn(`${stepPrefix}[${lane!.projectName}] ⚠️ ${downloadResolution} 菜单项点击未命中按钮（疑似失焦或点偏到遮罩），立即重开菜单补点 (尝试 ${menuAttempt}/4)`);
                        }
                        await closeOverlayIfPresent(Runtime, Input);
                      }
                    } else {
                      await closeOverlayIfPresent(Runtime, Input);
                    }
                  }

                  if (!downloadTriggered) {
                    throw new Error('未能打开本轮视频的下载菜单');
                  }

                  slotProgressMap.set(slotId, {
                    fraction: 0.91,
                    label: dlRetry > 1 ? `⬇️ 确认第 ${dlRetry} 次 ${downloadResolution} 下载启动...` : `⬇️ 确认 ${downloadResolution} 下载已启动...`
                  });
                  publishJobProgress();

                  // 12 秒启动确认门禁：确认 Flow 右侧下载框 / 浏览器下载事件 / 导出接口请求出现后立即放锁
                  const gate = await waitForFlowDownloadStartupConfirmation(
                    registry!,
                    dlSession!,
                    baselinePopups,
                    clickTime,
                    dlStagingDir,
                    existingDownloads,
                    () => dlSession!.behaviorMode !== 'allowAndName' && coordinator.getActiveDownloadLaneCount() <= 1,
                    stepPrefix,
                    checkCancel,
                    12_000
                  );
                  startupConfirmed = gate.confirmed;
                  startupPopupActive = gate.popupActive;
                  startupError = gate.retryableError || '';
                }, checkCancel);

                if (!startupConfirmed || !dlSession) {
                  lastDownloadError = startupError || '点击下载后 Flow 网页无响应';
                  console.warn(`${stepPrefix} ⚠️ 第 ${dlRetry}/3 次下载未获页面响应，跳过干等立即重试: ${lastDownloadError}`);
                  continue;
                }

                // 前台短锁已释放，进入多标签完全并行等待阶段
                const activeVidSession: ActiveDownloadCaptureSession = dlSession;
                slotProgressMap.set(slotId, {
                  fraction: 0.94,
                  label: dlRetry > 1 ? `⬇️ 重试拉取 ${downloadResolution} 视频...` : `⬇️ 等待 ${downloadResolution} 导出落盘...`
                });
                publishJobProgress();

                const outcome = await waitForFlowDownloadOrDirectPull(
                  client,
                  registry!,
                  activeVidSession,
                  clickTime,
                  dlStagingDir,
                  userVideoDir,
                  existingDownloads,
                  downloadResolution,
                  stepPrefix,
                  checkCancel,
                  {
                    baselinePopups,
                    initialPopupActive: startupPopupActive,
                    allowFilesystemFallback: () =>
                      activeVidSession.behaviorMode !== 'allowAndName' && coordinator.getActiveDownloadLaneCount() <= 1,
                    onProgressLabel: label => {
                      slotProgressMap.set(slotId, { fraction: 0.95, label });
                      publishJobProgress();
                    }
                  }
                );
                if (outcome.files.length > 0) {
                  movedVideos = outcome.files;
                } else if (outcome.retryableError) {
                  lastDownloadError = outcome.retryableError;
                  console.warn(`${stepPrefix} ⚠️ 第 ${dlRetry}/3 次下载未完成: ${lastDownloadError}`);
                }
              } finally {
                if (dlSession) coordinator.stopDownloadCapture(lane!, dlSession);
              }
            }

            if (movedVideos.length === 0) {
              throw new Error(
                lastDownloadError || `等待 ${downloadResolution} 视频下载超时，请在 Flow 中查看下载状态`
              );
            }
          }

          // ===== 阶段 4：无锁生成缩略图 & 写入视频库 / 回传服务器 =====
          for (const vidFile of movedVideos) {
            const fullVideoPath = path.join(userVideoDir, vidFile);
            const thumbFile = vidFile.replace(/\.[^/.]+$/, '.jpg');
            const fullThumbPath = path.join(userThumbDir, thumbFile);

            if (!worker) await generateVideoThumbnail(fullVideoPath, fullThumbPath);

            const relativePath = `${targetUserId}/${vidFile}`.replace(/\\/g, '/');
            task.downloadedFiles.push(relativePath);

            if (worker) {
              await worker.onVideo(relativePath, tIdx, 'video');
            } else {
              try {
                db.prepare('INSERT OR IGNORE INTO assets (user_id, job_id, type, file_path) VALUES (?, ?, ?, ?)').run(
                  targetUserId, jobId, 'video', relativePath
                );
              } catch (dbErr: any) {
                console.warn(`${stepPrefix} 写入 assets 表警告: ${dbErr.message}`);
              }
            }
          }

          completedLoops++;
          slotProgressMap.delete(slotId);
          publishJobProgress();
          return; // 本轮视频成功完成，跳出分级自愈重试循环
        } catch (err: any) {
          const msg = err?.message || String(err);
          const classified = classifyFlowError(msg);
          const isCancelled = msg === 'CANCELLED';
          const isExplicitFlowGenFail = stage === 'generating' && /^Flow 生成失败/.test(msg);
          const isUnusualActivity = isFlowUnusualActivityError(msg);
          const cdpCrashed = isCdpOrBrowserCrashError(msg);

          if (registry && claimedInRegistry) {
            await registry.releaseSlot(slotId).catch(() => {});
            claimedInRegistry = false;
          }

          // 专属自愈 Tier 1：遇到「我们发现了一些异常活动 / 浏览器扩展程序」风控时，
          // 原地旧标签重试必败，必须真正关闭当前被污染标签页 + 新开干净 Flow 标签页后再重试（不影响同机其他并发标签）
          if (!isCancelled && isUnusualActivity && !hasRecycledTabForUnusualActivity) {
            hasRecycledTabForUnusualActivity = true;
            const pauseMs = randomInt(4500, 6500);
            console.warn(
              `♻️ ${stepPrefix} 触发 Flow 异常活动风控，立即关闭故障标签页并新开干净标签页（静置 ${(pauseMs / 1000).toFixed(1)}s 后重试）: ${msg}`
            );
            slotProgressMap.set(slotId, {
              fraction: 0.06 * outputCount,
              label: `♻️ 触发异常活动风控，正在关闭标签页并重开 Flow 重试...`
            });
            publishJobProgress();

            if (lane) {
              await coordinator.recycleLaneTab(lane, slotId, msg);
              lane = null;
            }
            coordinator.unregisterActiveSlot(slotId);
            if (releaseSlotSemaphore) { releaseSlotSemaphore(); releaseSlotSemaphore = null; }
            await new Promise(r => setTimeout(r, pauseMs));
            localAttempt++;
            continue;
          }

          // 专属自愈 Tier 2：若关闭重建标签后依然触发异常活动，不再继续原地死磕：
          // - 号池模式：直接上抛为 RATE_LIMITED（触发风控），由调度器短暂冷却本节点 3 分钟并自动故障转移给其他健康节点
          // - 单机模式：安全排空重启一次受控浏览器后再重试 1 次
          if (!isCancelled && isUnusualActivity && hasRecycledTabForUnusualActivity) {
            if (!preferPoolFailover && selfHeal.aiVideoAutoRestartBrowser && localAttempt < maxLocalRetries) {
              console.warn(`🔄 ${stepPrefix} 重建标签后仍触发异常活动，单机模式升级为安全重启受控浏览器: ${msg}`);
              slotProgressMap.set(slotId, {
                fraction: 0.05 * outputCount,
                label: `⏳ 等待并发结束后安全重启浏览器以解除风控...`
              });
              publishJobProgress();

              if (lane) { await coordinator.releaseLane(lane, slotId); lane = null; }
              const restartRes = await coordinator.drainAndRestartBrowser({
                excludeSlotId: slotId,
                reason: msg,
                onStatus: (statusText) => {
                  slotProgressMap.set(slotId, { fraction: 0.05 * outputCount, label: statusText });
                  publishJobProgress();
                }
              });

              coordinator.unregisterActiveSlot(slotId);
              if (releaseSlotSemaphore) { releaseSlotSemaphore(); releaseSlotSemaphore = null; }
              if (restartRes.ok) {
                await new Promise(r => setTimeout(r, 4000));
                localAttempt++;
                continue;
              }
            } else {
              console.warn(`🛡️ ${stepPrefix} 重建干净标签页后仍触发异常活动，停止硬撞风控并交由号池冷却/转移: ${msg}`);
            }
          }

          const canRetryPreSubmit = stage === 'pre_submit' && classified.category === 'TRANSIENT' && localAttempt < maxLocalRetries;
          const canRetryExplicitGenFail =
            isExplicitFlowGenFail &&
            !isUnusualActivity &&
            classified.category === 'TRANSIENT' &&
            !hasRetriedCloudGenFailure &&
            localAttempt < maxLocalRetries;

          if (!isCancelled && (canRetryPreSubmit || canRetryExplicitGenFail)) {
            const nextAttempt = localAttempt + 1;
            const retryLabel = `(${nextAttempt}/${maxLocalRetries})`;

            if (canRetryExplicitGenFail) {
              hasRetriedCloudGenFailure = true;
              console.warn(`🔄 ${stepPrefix} Flow 云端偶发生成失败，准备 10s 后自动重试 ${retryLabel}: ${msg}`);
              slotProgressMap.set(slotId, { fraction: 0.08 * outputCount, label: `🔄 云端生成偶发异常，10秒后自动重试 ${retryLabel}...` });
              publishJobProgress();
              if (lane) { await coordinator.releaseLane(lane, slotId); lane = null; }
              coordinator.unregisterActiveSlot(slotId);
              if (releaseSlotSemaphore) { releaseSlotSemaphore(); releaseSlotSemaphore = null; }
              await new Promise(r => setTimeout(r, 10_000));
              localAttempt = nextAttempt;
              continue;
            }

            if (!cdpCrashed && localAttempt === 0) {
              console.warn(`🔄 ${stepPrefix} 提交前瞬态异常，启动 Tier 1 独立标签页刷新自愈 ${retryLabel}: ${msg}`);
              slotProgressMap.set(slotId, { fraction: 0.05 * outputCount, label: `🔄 页面加载/提交超时，刷新专属标签页重试中 ${retryLabel}...` });
              publishJobProgress();

              try {
                const liveClient = lane ? await coordinator.ensureLaneLiveClient(lane, worker).catch(() => null) : null;
                if (liveClient) {
                  await closeOverlayIfPresent(liveClient.Runtime, liveClient.Input).catch(() => {});
                  // 独立标签页归属本槽位独享，直接刷新不会干扰其他并发标签页
                  try {
                    await liveClient.Page.reload({ ignoreCache: true });
                  } catch {
                    await liveClient.Page.navigate({ url: FLOW_HOME_URL }).catch(() => {});
                  }
                  await new Promise(r => setTimeout(r, 5000));
                } else {
                  await new Promise(r => setTimeout(r, 5000));
                }
              } catch {}

              if (lane) { await coordinator.releaseLane(lane, slotId); lane = null; }
              coordinator.unregisterActiveSlot(slotId);
              if (releaseSlotSemaphore) { releaseSlotSemaphore(); releaseSlotSemaphore = null; }
              localAttempt = nextAttempt;
              continue;
            }

            if (!preferPoolFailover && selfHeal.aiVideoAutoRestartBrowser) {
              console.warn(`🔄 ${stepPrefix} 升级为 Tier 2 安全重启受控浏览器 ${retryLabel}: ${msg}`);
              slotProgressMap.set(slotId, {
                fraction: 0.05 * outputCount,
                label: `⏳ 等待并发结束后安全重启浏览器 ${retryLabel}...`
              });
              publishJobProgress();

              if (lane) { await coordinator.releaseLane(lane, slotId); lane = null; }
              const restartRes = await coordinator.drainAndRestartBrowser({
                excludeSlotId: slotId,
                reason: msg,
                onStatus: (statusText) => {
                  slotProgressMap.set(slotId, { fraction: 0.05 * outputCount, label: `${statusText} ${retryLabel}` });
                  publishJobProgress();
                }
              });

              coordinator.unregisterActiveSlot(slotId);
              if (releaseSlotSemaphore) { releaseSlotSemaphore(); releaseSlotSemaphore = null; }

              if (restartRes.ok) {
                const backoffMs = nextAttempt <= 1 ? 6000 : 15_000;
                slotProgressMap.set(slotId, {
                  fraction: 0.06 * outputCount,
                  label: `🔄 受控浏览器已重启就绪，${Math.round(backoffMs / 1000)}秒后重新执行 ${retryLabel}...`
                });
                publishJobProgress();
                await new Promise(r => setTimeout(r, backoffMs));
                slotProgressMap.delete(slotId);
                localAttempt = nextAttempt;
                continue;
              }
              console.error(`❌ ${stepPrefix} 安全重启受控浏览器失败: ${restartRes.error}`);
            }
          }

          failedLoops++;
          taskFailedFlags[tIdx] = true;
          task.lastErrorStage = lastStage;
          if (!firstErrorMessage) {
            firstErrorMessage = msg;
            firstErrorStage = lastStage;
          }
          if (isCancelled) {
            console.log(`🛑 ${stepPrefix} 任务已手动取消`);
          } else {
            console.error(`❌ ${stepPrefix} 执行异常 (阶段=${lastStage}, 已尝试=${localAttempt + 1}次):`, msg);
          }
          slotProgressMap.delete(slotId);
          return;
        } finally {
          if (registry && claimedInRegistry) {
            await registry.releaseSlot(slotId).catch(() => {});
          }
          if (lane) {
            await coordinator.releaseLane(lane, slotId).catch(() => {});
            lane = null;
          }
          coordinator.unregisterActiveSlot(slotId);
          if (releaseSlotSemaphore) {
            releaseSlotSemaphore();
            releaseSlotSemaphore = null;
          }
        }
      }
    };

    await Promise.all(workItems.map(item => runWorkItem(item)));
  } catch (err: any) {
    const msg = err?.message || String(err);
    failedLoops = Math.max(failedLoops, 1);
    if (!firstErrorMessage) {
      firstErrorMessage = msg;
      firstErrorStage = 'pre_submit';
    }
    if (msg === 'CANCELLED') {
      console.log(`🛑 [AI-VIDEO-${jobId}] 任务已被手动暂停或取消`);
    } else {
      console.error(`❌ [AI-VIDEO-${jobId}] 初始化或执行异常:`, msg);
    }
  } finally {
    cancelledAiVideoJobs.delete(jobId);
    if (sessionAcquired) {
      await coordinator.releaseSession();
    }
  }

  // 汇总每个子任务的最终状态
  tasks.forEach((t: any, idx: number) => {
    const isImg = t.mediaType === 'image';
    const requested = isImg ? normalizeFlowImageOutputCount(t.count) : Math.max(1, parseInt(t.count) || 1);
    const gotCount = t.downloadedFiles?.length || 0;
    const ok = !taskFailedFlags[idx] && (isImg ? gotCount >= 1 : gotCount >= requested);
    t.status = ok ? 'completed' : 'failed';
  });

  const allCompleted = failedLoops === 0 && tasks.every((t: any) => t.status === 'completed');
  if (allCompleted) {
    aiVideoJobProgress.set(jobId, {
      completed: Math.max(completedLoops, totalLoops),
      total: totalLoops,
      status: 'completed',
      message: `✅ 已完成 ${completedLoops}/${totalLoops} ${unitLabel}生成`
    });
  } else {
    const finalMsg =
      firstErrorMessage === 'CANCELLED'
        ? '🛑 任务已手动取消'
        : (firstErrorMessage || '部分或全部 Flow 任务生成失败').slice(0, 480);
    aiVideoJobProgress.set(jobId, {
      completed: completedLoops,
      total: totalLoops,
      status: 'failed',
      message: finalMsg
    });
  }

  return Array.isArray(input) ? tasks : { ...input, tasks, lastErrorStage: allCompleted ? undefined : firstErrorStage };
}

let triggerScanNow: (() => void) | null = null;
type ServerPoolTaskCallback = (
  jobId: string,
  outcome: 'completed' | 'failed',
  errorMsg: string,
  meta?: { lastErrorStage?: FlowExecutionStage; updatedTaskData?: any; resultFiles?: string[] }
) => { finalStatus: 'completed' | 'failed' | 'requeued'; requeuedToPool: boolean } | void;
let serverPoolTaskCallback: ServerPoolTaskCallback | null = null;

export function registerServerPoolTaskCallback(cb: ServerPoolTaskCallback): void {
  serverPoolTaskCallback = cb;
}

export function getRunningServerAiVideoCount(): number {
  const combined = new Set<string>(runningServerAiVideoJobs);
  for (const jobId of dispatchedServerAiVideoJobs) {
    combined.add(jobId);
  }
  return combined.size;
}

export function getRunningServerAiVideoSummary(): string {
  const summaries: string[] = [];
  for (const jobId of runningServerAiVideoJobs) {
    const p = aiVideoJobProgress.get(jobId);
    if (p) {
      summaries.push(`${p.completed}/${p.total}${p.message ? ` ${p.message.slice(0, 40)}` : ''}`);
    }
  }
  return summaries.join(' | ').slice(0, 240);
}

/**
 * 通过标准 CDP 检查受控 Chrome 窗口状态：
 * - 若被用户最小化到任务栏（windowState === 'minimized'），自动还原为 normal，避免 Chrome 冻结渲染和点击坐标失效；
 * - 若窗口被拖得过小（< 1000x720），自动扩充到正常桌面尺寸（>= 1280x960），防止 Flow 折叠工具栏或遮挡卡片；
 * - 可选激活指定标签页置前。
 */
export async function ensureFlowWindowVisible(
  client: any,
  targetId?: string,
  options?: { activateTab?: boolean; minWidth?: number; minHeight?: number }
): Promise<{ restoredFromMinimized: boolean; resized: boolean }> {
  let restoredFromMinimized = false;
  let resized = false;
  if (!client || typeof client.send !== 'function') {
    return { restoredFromMinimized, resized };
  }
  const minWidth = options?.minWidth ?? 1000;
  const minHeight = options?.minHeight ?? 720;
  try {
    const winInfo = await client.send('Browser.getWindowForTarget', targetId ? { targetId } : {});
    const windowId = winInfo?.windowId;
    const bounds = winInfo?.bounds || {};
    if (typeof windowId === 'number') {
      if (bounds.windowState === 'minimized') {
        await client.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'normal' }
        });
        restoredFromMinimized = true;
        await new Promise((r) => setTimeout(r, 180));
      }
      // 仅对 normal 窗口校验最小宽高；maximized / fullscreen 已经足够大且可见，无需缩回
      const currentState = restoredFromMinimized ? 'normal' : (bounds.windowState || 'normal');
      if (currentState === 'normal') {
        const curW = Number(bounds.width || 0);
        const curH = Number(bounds.height || 0);
        if ((curW > 0 && curW < minWidth) || (curH > 0 && curH < minHeight)) {
          await client.send('Browser.setWindowBounds', {
            windowId,
            bounds: {
              windowState: 'normal',
              width: Math.max(curW, 1280),
              height: Math.max(curH, 960)
            }
          });
          resized = true;
          await new Promise((r) => setTimeout(r, 120));
        }
      }
    }
  } catch {}
  if (options?.activateTab && client.Page?.bringToFront) {
    try {
      await client.Page.bringToFront();
    } catch {}
  }
  return { restoredFromMinimized, resized };
}

export async function openLocalFlowLoginPage(port = 9222): Promise<{ ok: boolean; error?: string }> {
  try {
    const launched = await ensureBrowserLaunched({ flow: port === FLOW_CHROME_PORT });
    if (!launched) {
      return { ok: false, error: `未能启动本机受控 Chrome（端口 ${port}），请确认本机已安装 Google Chrome` };
    }
    await new Promise((r) => setTimeout(r, 1000));
    const targets = await CDP.List({ host: '127.0.0.1', port });
    const pages = (targets || []).filter((t: any) => t && t.type === 'page');
    let flowTab = pages.find((t: any) => isFlowPage(String(t.url || '')));
    if (!flowTab) {
      flowTab = await CDP.New({ host: '127.0.0.1', port, url: FLOW_HOME_URL });
    }
    if (flowTab?.id) {
      let tmpClient: any = null;
      try {
        tmpClient = await CDP({ host: '127.0.0.1', target: flowTab.id, port });
        await ensureFlowWindowVisible(tmpClient, flowTab.id, { activateTab: true });
      } catch {} finally {
        if (tmpClient) {
          try { await tmpClient.close(); } catch {}
        }
      }
      await CDP.Activate({ host: '127.0.0.1', port, id: flowTab.id }).catch(() => {});
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || '拉起本机 Flow 浏览器失败' };
  }
}

export function triggerAiVideoWatcherScan(): void {
  triggerScanNow?.();
}

/**
 * 启动 AI 视频任务目录监听器 (task_ai_video)，支持同项目多任务 2～3 并发执行
 */
export function startAiVideoAutomationWatcher() {
  console.log('🎬 Google Flow AI 视频自动化引擎已启动（支持同项目 2～3 并发），监听目录:', aiVideoTaskDir);

  const processServerTaskFile = async (filePath: string, filename: string, jobId: string, taskData: any) => {
    try {
      console.log(`\n🎬 [FlowAI] 开始处理 AI 视频任务文件: ${filename}`);

      try {
        db.prepare('UPDATE tasks SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run('running', jobId);
      } catch (e) {}

      const updatedTaskData = await executeAiVideoBatch(taskData, jobId, taskData.userId);

      if (updatedTaskData && fs.existsSync(filePath)) {
        try {
          fs.writeFileSync(filePath, JSON.stringify(updatedTaskData, null, 2));
        } catch (e) {}
      }

      const resultFiles: string[] = [];
      const finishedTasks = Array.isArray(updatedTaskData) ? updatedTaskData : (updatedTaskData?.tasks || []);
      for (const task of finishedTasks) {
        if (Array.isArray(task.downloadedFiles)) resultFiles.push(...task.downloadedFiles);
      }
      const progress = aiVideoJobProgress.get(jobId);
      const finalStatus = progress?.status === 'failed' || !resultFiles.length || finishedTasks.some((task: any) => task.status === 'failed')
        ? 'failed' : 'completed';

      // 确保所有生成的视频/图片都已按实际类型登记在 assets 表
      if (resultFiles.length > 0) {
        for (const file of resultFiles) {
          try {
            const normalizedPath = file.replace(/\\/g, '/');
            const assetType = isFlowImageFilename(normalizedPath) ? 'image' : 'video';
            db.prepare('INSERT OR IGNORE INTO assets (user_id, job_id, type, file_path) VALUES (?, ?, ?, ?)').run(
              taskData.userId || 1,
              jobId,
              assetType,
              normalizedPath
            );
          } catch (e) {}
        }
      }

      try {
        const currentRow = db.prepare('SELECT status, worker_id FROM tasks WHERE id = ?').get(jobId) as any;
        const statusToSave = currentRow && currentRow.status === 'paused' ? 'paused' : finalStatus;
        const isPoolTask = taskData?.executionTarget === 'pool' || currentRow?.worker_id === 'local-server-id';
        const errorMsg = progress?.status === 'failed' ? (progress.message || '执行失败') : (finalStatus === 'failed' ? '未生成有效作品' : '');

        if (isPoolTask && statusToSave === 'failed' && serverPoolTaskCallback) {
          const lastErrorStage = !Array.isArray(updatedTaskData) ? updatedTaskData?.lastErrorStage : undefined;
          const outcome = serverPoolTaskCallback(jobId, 'failed', errorMsg, {
            lastErrorStage,
            updatedTaskData: updatedTaskData || taskData,
            resultFiles
          });
          if (outcome && outcome.requeuedToPool) {
            // Task has been automatically re-queued to another computer in the pool (with completed subtasks preserved)
            if (fs.existsSync(filePath)) {
              try { fs.unlinkSync(filePath); } catch {}
            }
            setTimeout(() => { aiVideoJobProgress.delete(jobId); }, 1000);
            return;
          }
        }

        const percent = statusToSave === 'completed' ? 100 : progress?.total
          ? Math.min(99, Math.round(progress.completed / progress.total * 100)) : 0;
        db.prepare(
          'UPDATE tasks SET status = ?, progress = ?, data = ?, result_files = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
        ).run(statusToSave, percent, JSON.stringify(updatedTaskData || taskData), JSON.stringify(resultFiles),
          statusToSave === 'failed' ? errorMsg : null, jobId);

        if (isPoolTask && statusToSave === 'completed' && serverPoolTaskCallback) {
          serverPoolTaskCallback(jobId, 'completed', '');
        }
      } catch (e) {
        console.error(`[FlowAI] 更新任务 ${jobId} 数据库状态失败:`, e);
      }

      if (fs.existsSync(filePath)) {
        const fileDir = path.dirname(filePath);
        const relativeSubDir = path.relative(aiVideoTaskDir, fileDir);
        const targetHistoryDir = path.join(aiVideoHistoryDir, relativeSubDir);
        if (!fs.existsSync(targetHistoryDir)) fs.mkdirSync(targetHistoryDir, { recursive: true });

        const historyPath = path.join(targetHistoryDir, filename);
        try {
          fs.renameSync(filePath, historyPath);
          console.log(`✅ [FlowAI] 任务文件 ${filename} 已执行完毕并归档至 ${targetHistoryDir}`);
        } catch (e: any) {
          console.error(`[FlowAI] 归档任务文件失败: ${e.message}`);
        }
      }

      setTimeout(() => {
        aiVideoJobProgress.delete(jobId);
      }, 3000);
    } catch (err) {
      console.error(`❌ [FlowAI] 处理任务 ${jobId} 异常:`, err);
    } finally {
      runningServerAiVideoJobs.delete(jobId);
      dispatchedServerAiVideoJobs.delete(jobId);
      triggerScanNow?.();
    }
  };

  const scanOnce = async () => {
    try {
      let allDirs = [aiVideoTaskDir];
      try {
        const subDirs = fs.readdirSync(aiVideoTaskDir).filter(f => {
          const fullPath = path.join(aiVideoTaskDir, f);
          return fs.statSync(fullPath).isDirectory() && f !== 'history';
        });
        allDirs = [...allDirs, ...subDirs.map(sd => path.join(aiVideoTaskDir, sd))];
      } catch (e) {}

      const taskFiles: { path: string; filename: string }[] = [];
      for (const dir of allDirs) {
        if (!fs.existsSync(dir)) continue;
        const files = fs.readdirSync(dir);
        files
          .filter(f => f.endsWith('.json') && fs.statSync(path.join(dir, f)).isFile())
          .forEach(f => {
            taskFiles.push({ path: path.join(dir, f), filename: f });
          });
      }

      const presentJobIds = new Set(taskFiles.map(item => item.filename.replace('.json', '')));
      for (const dispatchedId of Array.from(dispatchedServerAiVideoJobs)) {
        if (!presentJobIds.has(dispatchedId) && !runningServerAiVideoJobs.has(dispatchedId)) {
          dispatchedServerAiVideoJobs.delete(dispatchedId);
        }
      }

      if (taskFiles.length === 0) {
        if (Date.now() - lastHeartbeat > 60000) {
          lastHeartbeat = Date.now();
        }
        return;
      }

      for (const { path: filePath, filename } of taskFiles) {
        const jobId = filename.replace('.json', '');
        if (runningServerAiVideoJobs.has(jobId)) continue;

        let taskData: any;
        try {
          taskData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        } catch {
          continue;
        }

        const maxConcurrency = normalizeFlowConcurrency(taskData?.flowConcurrency);
        if (runningServerAiVideoJobs.size >= maxConcurrency) break;

        const isExplicitServerTask = taskData?.executionTarget === 'server';
        const isLocalPoolTask = taskData?.executionTarget === 'pool';
        const assignment = db.prepare(`SELECT tasks.status, tasks.worker_id, users.role, users.bound_worker_id
          FROM tasks JOIN users ON users.id = tasks.user_id WHERE tasks.id = ?`).get(jobId) as
          { status: string; worker_id?: string; role: string; bound_worker_id?: string } | undefined;
        if (assignment) {
          if (!['pending', 'running'].includes(assignment.status)) {
            dispatchedServerAiVideoJobs.delete(jobId);
            continue;
          }
          if (assignment.worker_id && assignment.worker_id !== 'local-server-id') {
            dispatchedServerAiVideoJobs.delete(jobId);
            continue;
          }
          if (isLocalPoolTask) {
            if (assignment.worker_id !== 'local-server-id') {
              dispatchedServerAiVideoJobs.delete(jobId);
              continue;
            }
          } else if (
            assignment.role !== 'admin' ||
            (!isExplicitServerTask && assignment.bound_worker_id && assignment.bound_worker_id !== 'local-server-id')
          ) {
            dispatchedServerAiVideoJobs.delete(jobId);
            continue;
          }
        }

        runningServerAiVideoJobs.add(jobId);
        dispatchedServerAiVideoJobs.delete(jobId);
        void processServerTaskFile(filePath, filename, jobId, taskData);
      }
    } catch (err) {
      console.error('❌ [FlowAI] 监听器异常:', err);
    }
  };

  triggerScanNow = () => {
    void scanOnce();
  };

  setInterval(() => {
    void scanOnce();
  }, 3000);
}

interface ObservedCreditCacheEntry {
  credits: number;
  observedAt: number;
  source?: string;
  googleEmail?: string | null;
}

const lastObservedCreditsByPort = new Map<number, ObservedCreditCacheEntry>();
const FLOW_ACCOUNT_CACHE_PATH = path.join(process.cwd(), 'data', 'flow_account_cache.json');
let accountCacheLoaded = false;

function ensureAccountCreditCacheLoaded() {
  if (accountCacheLoaded) return;
  accountCacheLoaded = true;
  try {
    if (!fs.existsSync(FLOW_ACCOUNT_CACHE_PATH)) return;
    const raw = fs.readFileSync(FLOW_ACCOUNT_CACHE_PATH, 'utf-8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw || '{}');
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed as Record<string, any>)) {
        const portNum = Number(k);
        const credits = Number(v?.credits);
        const observedAt = Number(v?.observedAt);
        if (Number.isFinite(portNum) && Number.isFinite(credits) && credits >= 0 && Number.isFinite(observedAt)) {
          lastObservedCreditsByPort.set(portNum, {
            credits: Math.floor(credits),
            observedAt,
            source: typeof v?.source === 'string' ? v.source : 'disk-cache',
            googleEmail: typeof v?.googleEmail === 'string' ? v.googleEmail : null
          });
        }
      }
    }
  } catch {}
}

function saveObservedCreditsCache(port: number, credits: number, source: string, googleEmail?: string | null) {
  if (!Number.isFinite(credits) || credits < 0 || credits > 10_000_000) return;
  ensureAccountCreditCacheLoaded();
  const prev = lastObservedCreditsByPort.get(port);
  const entry: ObservedCreditCacheEntry = {
    credits: Math.floor(credits),
    observedAt: Date.now(),
    source,
    googleEmail: googleEmail || prev?.googleEmail || null
  };
  lastObservedCreditsByPort.set(port, entry);
  try {
    const dir = path.dirname(FLOW_ACCOUNT_CACHE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const out: Record<string, ObservedCreditCacheEntry> = {};
    for (const [p, rec] of lastObservedCreditsByPort.entries()) {
      out[String(p)] = rec;
    }
    fs.writeFileSync(FLOW_ACCOUNT_CACHE_PATH, JSON.stringify(out, null, 2), 'utf-8');
  } catch {}
}

function loadObservedCreditsCache(port: number): ObservedCreditCacheEntry | null {
  ensureAccountCreditCacheLoaded();
  return lastObservedCreditsByPort.get(port) || null;
}

/**
 * 精准提取 Flow 余额 JSON 中的剩余可用积分：
 * 1. 排除 cost / price / required / perGeneration / spent / used / limit 等消耗/配置字段；
 * 2. 优先提取明确的总剩余余额字段（remainingCredits / availableCredits / creditBalance 等）；
 * 3. 若同时包含月度积分 + 充值积分等子桶（如 monthlyCredits: 1000, topUpCredits: 0），汇总有效余额而不是遇到 0 就早退！
 */
function extractReliableCreditsFromJson(obj: any, depth = 0, parentKey = ''): number | null {
  if (!obj || typeof obj !== 'object' || depth > 8) return null;
  if (Array.isArray(obj)) {
    let bestZero: number | null = null;
    for (const item of obj) {
      const found = extractReliableCreditsFromJson(item, depth + 1, parentKey);
      if (found !== null) {
        if (found > 0) return found;
        bestZero = 0;
      }
    }
    return bestZero;
  }

  const ignoreKeyRe = /cost|price|fee|required|perGeneration|deduct|spend|charge|limit|cap|threshold|min|max|used|spent|consumed|rate|duration|width|height/i;
  if (parentKey && ignoreKeyRe.test(parentKey)) return null;

  const parseNum = (v: any): number | null => {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10_000_000) return Math.floor(v);
    if (typeof v === 'string' && /^\d[\d,]*$/.test(v.trim())) {
      const n = Math.round(parseFloat(v.replace(/,/g, '').trim()));
      return Number.isFinite(n) && n >= 0 && n <= 10_000_000 ? n : null;
    }
    return null;
  };

  const primaryBalanceKeys = [
    'remainingCredits', 'availableCredits', 'creditBalance', 'remaining_credits',
    'available_credits', 'credit_balance', 'availableBalance', 'available_balance',
    'totalCredits', 'total_credits', 'aiCredits', 'videoCredits', 'video_credits',
    'g1Credits', 'g1_credits', 'credits', 'creditCount', 'credit_count', 'creditAmount', 'credit_amount'
  ];
  const bucketKeys = ['monthlyCredits', 'monthly_credits', 'topUpCredits', 'top_up_credits', 'bonusCredits', 'bonus_credits'];
  const nestedBalanceKeys = /credit|quota|balance/i.test(parentKey)
    ? ['remaining', 'available', 'balance', 'amount', 'value', 'count']
    : [];

  let fallbackZero = false;

  // 1. 先检查主余额字段（若某个字段为 0，先记下来继续检查其他字段，防止 topUp=0 抢答）
  for (const k of [...primaryBalanceKeys, ...nestedBalanceKeys]) {
    if (!Object.prototype.hasOwnProperty.call(obj, k) || ignoreKeyRe.test(k)) continue;
    const v = obj[k];
    const num = parseNum(v);
    if (num !== null) {
      if (num > 0) return num;
      fallbackZero = true;
    } else if (v && typeof v === 'object') {
      const nested = extractReliableCreditsFromJson(v, depth + 1, k);
      if (nested !== null) {
        if (nested > 0) return nested;
        fallbackZero = true;
      }
    }
  }

  // 2. 若包含子桶字段（如 monthlyCredits + topUpCredits），汇总求总可用积分
  let bucketSum = 0;
  let bucketCount = 0;
  for (const bk of bucketKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, bk)) continue;
    const num = parseNum(obj[bk]);
    if (num !== null) {
      bucketSum += num;
      bucketCount++;
    }
  }
  if (bucketCount > 0) {
    if (bucketSum > 0) return bucketSum;
    fallbackZero = true;
  }

  // 3. 递归扫描其余非忽略子对象
  for (const k of Object.keys(obj)) {
    if (ignoreKeyRe.test(k)) continue;
    const v = obj[k];
    if (v && typeof v === 'object') {
      const found = extractReliableCreditsFromJson(v, depth + 1, k);
      if (found !== null) {
        if (found > 0) return found;
        fallbackZero = true;
      }
    }
  }

  return fallbackZero ? 0 : null;
}

export interface FlowAccountHealthProbe {
  browserConnected: boolean;
  workspaceReady: boolean;
  needsAuth: boolean;
  authReason: string;
  googleEmail: string | null;
  credits: number | null;
  creditConfidence: 'high' | 'low' | 'none';
  creditSource: string;
  currentUrl: string;
  pageTitle: string;
  probedAt: number;
}

export async function probeFlowAccountHealth(options?: {
  port?: number;
  allowLaunch?: boolean;
  allowMenuPeek?: boolean;
  bringToFront?: boolean;
}): Promise<FlowAccountHealthProbe> {
  const port = options?.port ?? FLOW_CHROME_PORT;
  const allowLaunch = Boolean(options?.allowLaunch);
  const allowMenuPeek = Boolean(options?.allowMenuPeek);
  const bringToFront = Boolean(options?.bringToFront);
  const now = Date.now();
  const fallback: FlowAccountHealthProbe = {
    browserConnected: false,
    workspaceReady: false,
    needsAuth: false,
    authReason: '',
    googleEmail: null,
    credits: null,
    creditConfidence: 'none',
    creditSource: '',
    currentUrl: '',
    pageTitle: '',
    probedAt: now
  };

  let targets: any[] = [];
  let didLaunchBrowser = false;
  try {
    targets = await CDP.List({ host: '127.0.0.1', port });
  } catch {
    if (allowLaunch) {
      try {
        const launched = await ensureBrowserLaunched({ flow: port === FLOW_CHROME_PORT });
        if (launched) {
          didLaunchBrowser = true;
          await new Promise((r) => setTimeout(r, 1200));
          targets = await CDP.List({ host: '127.0.0.1', port });
        }
      } catch {}
    }
  }

  if (!Array.isArray(targets) || targets.length === 0) {
    return fallback;
  }

  const pageTargets = targets.filter((t: any) => t && t.type === 'page' && t.id);
  let target =
    pageTargets.find((t: any) => isFlowPage(String(t.url || ''))) ||
    pageTargets.find((t: any) => /accounts\.google\.com|google\.com\/sorry/i.test(String(t.url || '')));

  let didOpenNewFlowTab = false;
  if (!target && allowLaunch) {
    try {
      const created = await CDP.New({ host: '127.0.0.1', port, url: FLOW_HOME_URL });
      if (created?.id) {
        target = created;
        didOpenNewFlowTab = true;
      }
    } catch {}
  }

  if (!target) {
    target = pageTargets[0];
  }

  if (!target) {
    return { ...fallback, browserConnected: true };
  }

  const parseCreditValNode = (rawNum: string, suffix?: string): number | null => {
    const cleaned = String(rawNum || '').replace(/,/g, '').trim();
    const f = parseFloat(cleaned);
    if (!Number.isFinite(f) || f < 0) return null;
    const mult = suffix && /k/i.test(suffix) ? 1000 : 1;
    const n = Math.round(f * mult);
    return n >= 0 && n <= 10000000 ? n : null;
  };

  const extractCreditsFromJsonNode = (obj: any, depth = 0, parentKey = ''): number | null =>
    extractReliableCreditsFromJson(obj, depth, parentKey);

  const extractCreditsFromTextNode = (txt: string, isPopup = false): number | null => {
    if (!txt) return null;
    const isLikelyYearOrUnit = (fullText: string, matchIdx: number, matchLen: number, rawNum: string): boolean => {
      const trailing = fullText.slice(matchIdx + matchLen, matchIdx + matchLen + 14);
      if (/^\s*(?:年|月|日|\/20\d\d|:\d\d|%|px\b|gb\b|tb\b|mb\b|fps\b|hz\b)/i.test(trailing)) return true;
      const numOnly = rawNum.replace(/,/g, '');
      if (!rawNum.includes(',') && /^20[2-3]\d$/.test(numOnly)) {
        const ctx = fullText.slice(Math.max(0, matchIdx - 28), matchIdx + matchLen + 20);
        if (/重置|刷新|到期|reset|renew|expire|until|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d{1,2}\s*月/i.test(ctx)) {
          return true;
        }
      }
      return false;
    };

    if (/credit|积分|積分|点数|點數|\bai\b/i.test(txt)) {
      const ratioMatch = txt.match(/(?:^|[^\d/])(\d[\d,]*)\s*\/\s*(\d[\d,]*)(?![\d/])/);
      if (ratioMatch) {
        const a = parseCreditValNode(ratioMatch[1]);
        const b = parseCreditValNode(ratioMatch[2]);
        if (a !== null && b !== null && b >= 10 && a <= b && !(b >= 2020 && b <= 2039 && a <= 31)) {
          return a;
        }
      }
    }

    const numBeforeKw = /(\d[\d,]*(?:\.\d+)?)\s*(k)?(?:\s*(?:google|monthly|remaining|available|left|total|ai|pro|ultra|个|個|點|点|可用|剩余|剩餘|每月|当前|當前|的|\n)){0,6}\s*(?:credits?|pts|积分|積分|點數|点数)(?!\s*\/\s*s)/gi;
    for (const m of txt.matchAll(numBeforeKw)) {
      const idx = m.index ?? 0;
      if (isLikelyYearOrUnit(txt, idx, m[0].length, m[1])) continue;
      const val = parseCreditValNode(m[1], m[2]);
      if (val !== null) return val;
    }

    const kwBeforeNum = /(?:(?:google\s*)?(?:ai\s*)?(?:credits?|积分|積分|點數|点数)|(?:剩余|剩餘|可用|当前|當前)\s*(?:ai\s*)?(?:积分|積分|點數|点数|余额|餘額))[^\d]{0,32}?(\d[\d,]*(?:\.\d+)?)\s*(k)?/gi;
    for (const m of txt.matchAll(kwBeforeNum)) {
      const idx = m.index ?? 0;
      if (isLikelyYearOrUnit(txt, idx, m[0].length, m[1])) continue;
      const val = parseCreditValNode(m[1], m[2]);
      if (val !== null) return val;
    }

    if (isPopup) {
      const lines = txt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const isCreditKw = (s: string) => /credit|积分|積分|點數|点数|余额|餘額|剩余|剩餘|可用|monthly|top\s*up|充值|manage|管理|pro\b|ultra\b|google\s*one/i.test(s);
      const parseStandalone = (line: string): { val: number; hasComma: boolean; isYear: boolean } | null => {
        const sm = line.match(/^(\d{1,3}(?:,\d{3})+|\d{1,7})(?:\s*(k))?$/i);
        if (!sm) return null;
        const val = parseCreditValNode(sm[1], sm[2]);
        if (val === null) return null;
        return { val, hasComma: sm[1].includes(','), isYear: !sm[1].includes(',') && val >= 2024 && val <= 2035 };
      };
      for (let i = 0; i < lines.length; i++) {
        const parsed = parseStandalone(lines[i]);
        if (!parsed || parsed.isYear) continue;
        const nearKw = [lines[i - 2], lines[i - 1], lines[i + 1], lines[i + 2]].some((l) => l && isCreditKw(l));
        if (nearKw) return parsed.val;
      }
      if (isCreditKw(txt) || lines.length <= 12) {
        for (const line of lines) {
          const parsed = parseStandalone(line);
          if (parsed && parsed.hasComma) return parsed.val;
        }
        for (const line of lines) {
          const parsed = parseStandalone(line);
          if (parsed && !parsed.isYear) return parsed.val;
        }
      }
    }
    return null;
  };

  let client: any = null;
  try {
    client = await CDP({ host: '127.0.0.1', target: target.id, port });

    // 自动检测并还原被最小化或拉得过小的受控 Chrome 窗口；手动点击「检测」或刚打开 Flow 时同时激活标签页置前
    if (allowMenuPeek || bringToFront || didOpenNewFlowTab || didLaunchBrowser) {
      await ensureFlowWindowVisible(client, target.id, { activateTab: bringToFront || didOpenNewFlowTab });
      if (bringToFront || didOpenNewFlowTab) {
        await CDP.Activate({ host: '127.0.0.1', port, id: target.id }).catch(() => {});
      }
    }

    // 若本次刚拉起浏览器/刚新建 Flow 标签页，等待 Flow 页面基本加载与渲染完成（最多 15 秒）再读取余额
    if (didOpenNewFlowTab || didLaunchBrowser) {
      const waitDeadline = Date.now() + 15_000;
      while (Date.now() < waitDeadline) {
        try {
          const readyCheck = await client.Runtime.evaluate({
            returnByValue: true,
            expression: `(() => {
              const url = String(location.href || '');
              const lower = url.toLowerCase();
              const isAuth = lower.includes('accounts.google.com') || lower.includes('/signin') || lower.includes('/sorry/');
              const isFlow = /^https:\\/\\/(?:flow\\.google(?:\\.com)?(?:[/?#]|$)|labs\\.google\\/(?:[^/?#]+\\/)*flow(?:[/?#]|$))/i.test(url);
              const txtLen = String(document.body?.innerText || '').trim().length;
              const hasUi = Boolean(
                document.querySelector('[contenteditable="true"], textarea, header img, button img, [aria-label*="@"]')
              );
              return {
                readyState: document.readyState,
                isAuth,
                isFlow,
                txtLen,
                hasUi
              };
            })()`
          });
          const r = readyCheck?.result?.value;
          if (r && r.readyState === 'complete') {
            if (r.isAuth) break;
            if (r.isFlow && (r.hasUi || r.txtLen > 60)) {
              await new Promise((res) => setTimeout(res, 1200));
              break;
            }
          }
        } catch {}
        await new Promise((res) => setTimeout(res, 700));
      }
    }

    // Passive CDP network capture during probe (catches XHR/fetch JSON triggered by opening credits popup)
    let networkCapturedCredits: number | null = null;
    let networkCapturedSource = '';
    const pendingNetworkReads: Promise<void>[] = [];
    try {
      await client.Network.enable();
      client.Network.responseReceived((params: any) => {
        try {
          const reqUrl = String(params?.response?.url || '');
          const mime = String(params?.response?.mimeType || '').toLowerCase();
          const status = Number(params?.response?.status || 0);
          if (status < 200 || status >= 300) return;
          if (!mime.includes('json') && !mime.includes('javascript') && !mime.includes('text')) return;
          if (!/credit|balance|quota|trpc|aisandbox|fx\/api|entitlement|subscription|billing|tier|user|batchexecute/i.test(reqUrl)) return;
          const reqId = params.requestId;
          const p = (async () => {
            try {
              await new Promise((r) => setTimeout(r, 90));
              const bodyRes = await client.Network.getResponseBody({ requestId: reqId });
              const rawBody = bodyRes?.base64Encoded
                ? Buffer.from(String(bodyRes.body || ''), 'base64').toString('utf8')
                : String(bodyRes?.body || '');
              if (!rawBody || rawBody.length > 500_000) return;
              const cleaned = rawBody.replace(/^\)\]\}'\s*/, '').trim();
              try {
                const parsed = JSON.parse(cleaned);
                const found = extractCreditsFromJsonNode(parsed);
                if (found !== null && networkCapturedCredits === null) {
                  networkCapturedCredits = found;
                  networkCapturedSource = 'cdp-network';
                }
              } catch {
                const m = cleaned.match(/"(?:remainingCredits|availableCredits|creditBalance|aiCredits|totalCredits|credits|remaining_credits|available_credits|credit_balance)"\s*:\s*"?(\d{1,8})"?/i);
                if (m && networkCapturedCredits === null) {
                  const n = parseInt(m[1], 10);
                  if (Number.isFinite(n) && n >= 0 && n <= 10000000) {
                    networkCapturedCredits = n;
                    networkCapturedSource = 'cdp-network-raw';
                  }
                }
              }
            } catch {}
          })();
          pendingNetworkReads.push(p);
        } catch {}
      });
    } catch {}

    const evalRes = await client.Runtime.evaluate({
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const ALLOW_MENU_PEEK = ${allowMenuPeek ? 'true' : 'false'};
        const url = String(location.href || '');
        const title = String(document.title || '');
        const bodyText = String(document.body?.innerText || '').slice(0, 16000);
        const lowerUrl = url.toLowerCase();
        const lowerText = bodyText.toLowerCase();
        const isFlow = /^https:\\/\\/(?:flow\\.google(?:\\.com)?(?:[/?#]|$)|labs\\.google\\/(?:[^/?#]+\\/)*flow(?:[/?#]|$))/i.test(url);
        const isLabsOrigin = /labs\\.google/i.test(location.hostname || '');

        // 1. Auth / Captcha detection
        let needsAuth = false;
        let authReason = '';
        if (lowerUrl.includes('accounts.google.com') || lowerUrl.includes('/signin') || lowerUrl.includes('/servicelogin')) {
          needsAuth = true;
          authReason = 'Google 账号未登录或登录已过期';
        } else {
          const hasVisibleCaptchaChallenge = (() => {
            if (lowerUrl.includes('/sorry/') || document.querySelector('#captcha-form')) return true;
            const challengeFrames = Array.from(document.querySelectorAll('iframe[src*="recaptcha"][src*="bframe"], iframe[title*="recaptcha challenge" i], iframe[title*="人机验证"]'));
            for (const f of challengeFrames) {
              const style = window.getComputedStyle(f);
              const parentStyle = f.parentElement ? window.getComputedStyle(f.parentElement) : null;
              if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.1) continue;
              if (parentStyle && (parentStyle.display === 'none' || parentStyle.visibility === 'hidden' || parseFloat(parentStyle.opacity || '1') < 0.1)) continue;
              const rect = f.getBoundingClientRect();
              if (rect.width >= 200 && rect.height >= 200 && rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth) {
                return true;
              }
            }
            return false;
          })();
          if (hasVisibleCaptchaChallenge) {
            needsAuth = true;
            authReason = '触发 Google 人机验证 (reCAPTCHA)';
          } else if (/verify it'?s you|confirm you'?re not a robot|sign in to continue|登录以继续/i.test(bodyText) && !document.querySelector('[contenteditable="true"], textarea')) {
            needsAuth = true;
            authReason = '页面要求重新登录或身份验证';
          }
        }

        const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/;
        let googleEmail = null;
        let credits = null;
        let creditSource = '';
        let menuOpened = false;
        let popupDebugSnippet = '';

        const parseCreditValue = (rawNum, suffix) => {
          const cleaned = String(rawNum || '').replace(/,/g, '').trim();
          const f = parseFloat(cleaned);
          if (!Number.isFinite(f) || f < 0) return null;
          const mult = suffix && /k/i.test(suffix) ? 1000 : 1;
          const n = Math.round(f * mult);
          return n >= 0 && n <= 10000000 ? n : null;
        };

        const extractCreditsFromObj = (obj, depth = 0, parentKey = '') => {
          if (!obj || typeof obj !== 'object' || depth > 7) return null;
          if (Array.isArray(obj)) {
            let bestZero = null;
            for (const item of obj) {
              const found = extractCreditsFromObj(item, depth + 1, parentKey);
              if (found !== null) {
                if (found > 0) return found;
                bestZero = 0;
              }
            }
            return bestZero;
          }
          const ignoreKeyRe = /cost|price|fee|required|perGeneration|deduct|spend|charge|limit|cap|threshold|min|max|used|spent|consumed|rate|duration|width|height/i;
          if (parentKey && ignoreKeyRe.test(parentKey)) return null;

          const primaryKeys = [
            'remainingCredits', 'availableCredits', 'creditBalance', 'remaining_credits',
            'available_credits', 'credit_balance', 'availableBalance', 'available_balance',
            'totalCredits', 'total_credits', 'aiCredits', 'videoCredits', 'g1Credits',
            'credits', 'creditCount', 'creditAmount'
          ];
          const bucketKeys = ['monthlyCredits', 'monthly_credits', 'topUpCredits', 'top_up_credits', 'bonusCredits'];
          const extraKeys = /credit|quota|balance/i.test(parentKey)
            ? ['remaining', 'available', 'amount', 'value', 'count']
            : [];
          let sawZero = false;

          for (const k of [...primaryKeys, ...extraKeys]) {
            if (!Object.prototype.hasOwnProperty.call(obj, k) || ignoreKeyRe.test(k)) continue;
            const v = obj[k];
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10000000) {
              const n = Math.floor(v);
              if (n > 0) return n;
              sawZero = true;
            } else if (typeof v === 'string' && /^\\d[\\d,]*$/.test(v.trim())) {
              const parsed = parseCreditValue(v, '');
              if (parsed !== null) {
                if (parsed > 0) return parsed;
                sawZero = true;
              }
            } else if (v && typeof v === 'object') {
              const nested = extractCreditsFromObj(v, depth + 1, k);
              if (nested !== null) {
                if (nested > 0) return nested;
                sawZero = true;
              }
            }
          }

          let bSum = 0;
          let bCnt = 0;
          for (const bk of bucketKeys) {
            if (!Object.prototype.hasOwnProperty.call(obj, bk)) continue;
            const v = obj[bk];
            const parsed = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : (typeof v === 'string' && /^\\d[\\d,]*$/.test(v.trim()) ? parseCreditValue(v, '') : null);
            if (parsed !== null) {
              bSum += parsed;
              bCnt++;
            }
          }
          if (bCnt > 0) {
            if (bSum > 0) return bSum;
            sawZero = true;
          }

          for (const k of Object.keys(obj)) {
            if (ignoreKeyRe.test(k)) continue;
            const v = obj[k];
            if (v && typeof v === 'object') {
              const found = extractCreditsFromObj(v, depth + 1, k);
              if (found !== null) {
                if (found > 0) return found;
                sawZero = true;
              }
            }
          }
          return sawZero ? 0 : null;
        };

        const isLikelyYearOrUnit = (fullText, matchIdx, matchLen, rawNum) => {
          const trailing = fullText.slice(matchIdx + matchLen, matchIdx + matchLen + 14);
          if (/^\\s*(?:年|月|日|\\/20\\d\\d|:\\d\\d|%|px\\b|gb\\b|tb\\b|mb\\b|fps\\b|hz\\b)/i.test(trailing)) return true;
          const numOnly = String(rawNum || '').replace(/,/g, '');
          if (!String(rawNum || '').includes(',') && /^20[2-3]\\d$/.test(numOnly)) {
            const ctx = fullText.slice(Math.max(0, matchIdx - 28), matchIdx + matchLen + 20);
            if (/重置|刷新|到期|reset|renew|expire|until|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\\d{1,2}\\s*月/i.test(ctx)) {
              return true;
            }
          }
          return false;
        };

        const extractCreditsFromText = (txt) => {
          if (!txt) return null;
          if (/credit|积分|積分|点数|點數|\\bai\\b/i.test(txt)) {
            const ratioMatch = txt.match(/(?:^|[^\\d\\/])(\\d[\\d,]*)\\s*\\/\\s*(\\d[\\d,]*)(?![\\d\\/])/);
            if (ratioMatch) {
              const a = parseCreditValue(ratioMatch[1], '');
              const b = parseCreditValue(ratioMatch[2], '');
              if (a !== null && b !== null && b >= 10 && a <= b && !(b >= 2020 && b <= 2039 && a <= 31)) {
                return a;
              }
            }
          }
          const numBeforeKw = /(\\d[\\d,]*(?:\\.\\d+)?)\\s*(k)?(?:\\s*(?:google|monthly|remaining|available|left|total|ai|pro|ultra|个|個|點|点|可用|剩余|剩餘|每月|当前|當前|的|\\n)){0,6}\\s*(?:credits?|pts|积分|積分|點數|点数)(?!\\s*\\/\\s*s)/gi;
          for (const m of txt.matchAll(numBeforeKw)) {
            const idx = m.index ?? 0;
            if (isLikelyYearOrUnit(txt, idx, m[0].length, m[1])) continue;
            const val = parseCreditValue(m[1], m[2]);
            if (val !== null) return val;
          }
          const kwBeforeNum = /(?:(?:google\\s*)?(?:ai\\s*)?(?:credits?|积分|積分|點數|点数)|(?:剩余|剩餘|可用|当前|當前)\\s*(?:ai\\s*)?(?:积分|積分|點數|点数|余额|餘額))[^\\d]{0,32}?(\\d[\\d,]*(?:\\.\\d+)?)\\s*(k)?/gi;
          for (const m of txt.matchAll(kwBeforeNum)) {
            const idx = m.index ?? 0;
            if (isLikelyYearOrUnit(txt, idx, m[0].length, m[1])) continue;
            const val = parseCreditValue(m[1], m[2]);
            if (val !== null) return val;
          }
          return null;
        };

        const extractCreditsFromPopupText = (popupText) => {
          if (!popupText) return null;
          const direct = extractCreditsFromText(popupText);
          if (direct !== null) return direct;
          const lines = popupText.split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
          const isCreditKw = (s) => /credit|积分|積分|點數|点数|余额|餘額|剩余|剩餘|可用|monthly|top\\s*up|充值|manage|管理|pro\\b|ultra\\b|google\\s*one/i.test(s);
          const parseStandalone = (line) => {
            const sm = line.match(/^(\\d{1,3}(?:,\\d{3})+|\\d{1,7})(?:\\s*(k))?$/i);
            if (!sm) return null;
            const val = parseCreditValue(sm[1], sm[2]);
            if (val === null) return null;
            return { val, hasComma: sm[1].includes(','), isYear: !sm[1].includes(',') && val >= 2024 && val <= 2035 };
          };
          for (let i = 0; i < lines.length; i++) {
            const parsed = parseStandalone(lines[i]);
            if (!parsed || parsed.isYear) continue;
            const nearKw = [lines[i - 2], lines[i - 1], lines[i + 1], lines[i + 2]].some((l) => l && isCreditKw(l));
            if (nearKw) return parsed.val;
          }
          if (isCreditKw(popupText) || lines.length <= 12) {
            for (const line of lines) {
              const parsed = parseStandalone(line);
              if (parsed && parsed.hasComma) return parsed.val;
            }
            for (const line of lines) {
              const parsed = parseStandalone(line);
              if (parsed && !parsed.isYear) return parsed.val;
            }
          }
          return null;
        };

        const collectVisibleLinesDeep = (root) => {
          const out = [];
          const seenRoots = new Set();
          const walk = (node) => {
            if (!node || seenRoots.has(node)) return;
            if (node.nodeType === 1 || node.nodeType === 11) {
              seenRoots.add(node);
            }
            if (node.nodeType === 1) {
              const el = node;
              const tag = el.tagName;
              if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'SVG') return;
              const style = window.getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.05) return;
              const aria = (el.getAttribute('aria-label') || '').trim();
              if (aria && aria.length <= 140) out.push(aria);
              const titleAttr = (el.getAttribute('title') || '').trim();
              if (titleAttr && titleAttr.length <= 140) out.push(titleAttr);
              if (el.shadowRoot) {
                walk(el.shadowRoot);
              }
            }
            const children = node.childNodes || [];
            for (const child of children) {
              if (child.nodeType === 3) {
                const raw = String(child.nodeValue || '').trim();
                if (raw) {
                  for (const seg of raw.split(/\\r?\\n/)) {
                    const t = seg.trim();
                    if (t && t.length <= 180) out.push(t);
                  }
                }
              } else if (child.nodeType === 1) {
                walk(child);
              }
            }
          };
          walk(root);
          return out;
        };

        // 2. Layer 1: Same-origin Google Flow session & official credits APIs (zero UI clicks!)
        if (isFlow && !needsAuth) {
          let accessToken = null;
          const sessionPaths = isLabsOrigin
            ? ['/fx/api/auth/session', '/api/auth/session']
            : ['/api/auth/session', '/fx/api/auth/session'];
          for (const sPath of sessionPaths) {
            try {
              const sRes = await fetch(sPath, {
                credentials: 'include',
                signal: AbortSignal.timeout(3500)
              });
              if (sRes.ok) {
                const session = await sRes.json().catch(() => null);
                if (session && typeof session === 'object') {
                  const sessEmail = session?.user?.email;
                  if (typeof sessEmail === 'string' && emailRegex.test(sessEmail)) {
                    googleEmail = sessEmail.trim().toLowerCase();
                  }
                  accessToken = session?.access_token || session?.accessToken || accessToken;
                  const sessCredits = extractCreditsFromObj(session);
                  if (sessCredits !== null) {
                    credits = sessCredits;
                    creditSource = 'auth-session';
                  }
                  if (googleEmail || accessToken) break;
                }
              }
            } catch {}
          }

          // Official aisandbox credits endpoint using session Bearer token
          if (credits === null && typeof accessToken === 'string' && accessToken.length > 20) {
            const apiUrls = [
              'https://aisandbox-pa.googleapis.com/v1/credits',
              'https://aisandbox-pa.googleapis.com/v1/user:getCredits'
            ];
            for (const apiUrl of apiUrls) {
              try {
                const cRes = await fetch(apiUrl, {
                  method: 'GET',
                  headers: { Authorization: 'Bearer ' + accessToken },
                  signal: AbortSignal.timeout(4500)
                });
                if (cRes.ok) {
                  const data = await cRes.json().catch(() => null);
                  const found = extractCreditsFromObj(data);
                  if (found !== null) {
                    credits = found;
                    creditSource = 'aisandbox-api';
                    break;
                  }
                }
              } catch {}
            }
          }

          // Fallback same-origin Flow tRPC endpoints
          if (credits === null) {
            const trpcUrls = [
              '/fx/api/trpc/videoFx.getVideoCreditStatus?input=%7B%22json%22%3Anull%7D',
              '/fx/api/trpc/credits.getCredits?input=%7B%22json%22%3Anull%7D',
              '/fx/api/trpc/user.getCreditStatus?input=%7B%22json%22%3Anull%7D'
            ];
            for (const tUrl of trpcUrls) {
              try {
                const tRes = await fetch(tUrl, {
                  credentials: 'include',
                  signal: AbortSignal.timeout(3500)
                });
                if (tRes.ok) {
                  const data = await tRes.json().catch(() => null);
                  const found = extractCreditsFromObj(data);
                  if (found !== null) {
                    credits = found;
                    creditSource = 'trpc';
                    break;
                  }
                }
              } catch {}
            }
          }

          // Check Next.js hydrated page data if available
          if (credits === null && window.__NEXT_DATA__) {
            const found = extractCreditsFromObj(window.__NEXT_DATA__);
            if (found !== null) {
              credits = found;
              creditSource = 'next-data';
            }
          }
        }

        // 3. Extract Google email from DOM if not found in session
        if (!googleEmail) {
          const candidates = document.querySelectorAll('a[aria-label*="@"], button[aria-label*="@"], img[alt*="@"], [title*="@"], [data-email], header button, header a');
          for (const el of candidates) {
            const raw = [
              el.getAttribute('data-email') || '',
              el.getAttribute('aria-label') || '',
              el.getAttribute('title') || '',
              el.getAttribute('alt') || '',
              (el.textContent || '').slice(0, 120)
            ].join(' ');
            const m = raw.match(emailRegex);
            if (m && !m[0].toLowerCase().endsWith('@example.com')) {
              googleEmail = m[0].toLowerCase();
              break;
            }
          }
        }
        if (!googleEmail) {
          const bodyMatch = bodyText.match(emailRegex);
          if (bodyMatch && !bodyMatch[0].toLowerCase().endsWith('@example.com')) {
            googleEmail = bodyMatch[0].toLowerCase();
          }
        }

        // 4. Layer 2: Silent DOM scan for visible credits (STRICTLY header/banner only! Never scan prompt composer/generate button where per-video cost like "10 credits" or "0 credits" is shown!)
        const isCostBadgeText = (s) => /(?:per\\s*(?:video|image|generation|run|sec)|\\bcost\\b|\\bgenerate\\b|每次|每条|每張|每张|消耗|花费|花費|单次|單次|生成)/i.test(String(s || ''));
        const scanDomForCredits = (root, isPopup = false) => {
          if (!root) return null;
          const els = root.querySelectorAll('button, a, span, div, p, li, h1, h2, h3, h4');
          for (const el of els) {
            if (!isPopup && el.closest('.base-prompt-box, .ProseMirror, flow-grid-tile-container, flow-tile-container, [role="menu"], [role="listbox"]')) {
              continue;
            }
            if (el.children.length > 5) continue;
            const label = [
              el.getAttribute('aria-label') || '',
              el.getAttribute('title') || '',
              el.textContent || ''
            ].join(' ').trim();
            if (!label || label.length > 140) continue;
            if (!isPopup && isCostBadgeText(label)) continue;
            const found = extractCreditsFromText(label);
            if (found !== null) return found;
          }
          if (isPopup) {
            const deepText = collectVisibleLinesDeep(root).join('\\n');
            const deepFound = extractCreditsFromPopupText(deepText);
            if (deepFound !== null) return deepFound;
            const rawText = String(root.innerText || '').slice(0, 16000);
            return extractCreditsFromPopupText(rawText);
          }
          return null;
        };

        if (credits === null) {
          const headerRoot = document.querySelector('header, [role="banner"], nav');
          if (headerRoot) {
            const domVal = scanDomForCredits(headerRoot, false);
            if (domVal !== null) {
              credits = domVal;
              creditSource = 'dom-header';
            }
          }
        }

        // 5. Layer 3: Safe profile avatar menu peek (only on explicit manual probe when idle)
        if (credits === null && ALLOW_MENU_PEEK && isFlow && !needsAuth) {
          try {
            const vw = window.innerWidth || 1280;
            const buttons = Array.from(document.querySelectorAll('button, [role="button"], a'));
            let avatarBtn = null;
            for (const btn of buttons) {
              const rect = btn.getBoundingClientRect();
              if (rect.width < 20 || rect.height < 20 || rect.top > 110 || rect.right < vw - 220) continue;
              const aria = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('title') || '') + ' ' + (btn.getAttribute('mattooltip') || '')).toLowerCase();
              const hasImg = Boolean(btn.querySelector('img'));
              if (hasImg || aria.includes('@') || aria.includes('account') || aria.includes('profile') || aria.includes('credit') || aria.includes('账号') || aria.includes('账户') || aria.includes('积分')) {
                avatarBtn = btn;
                break;
              }
            }
            if (avatarBtn) {
              const rootEl = document.body || document.documentElement;
              const beforeLineCounts = new Map();
              for (const line of collectVisibleLinesDeep(rootEl)) {
                beforeLineCounts.set(line, (beforeLineCounts.get(line) || 0) + 1);
              }
              avatarBtn.click();
              menuOpened = true;

              let lastDiffText = '';
              for (let attempt = 0; attempt < 13; attempt++) {
                await new Promise((r) => setTimeout(r, 250));

                // 5a. Compute newly appeared visible lines (including open Shadow DOM)
                const afterLines = collectVisibleLinesDeep(rootEl);
                const remainingBefore = new Map(beforeLineCounts);
                const newLines = [];
                for (const line of afterLines) {
                  const cnt = remainingBefore.get(line) || 0;
                  if (cnt > 0) {
                    remainingBefore.set(line, cnt - 1);
                  } else {
                    newLines.push(line);
                  }
                }
                const diffText = newLines.join('\\n').trim();
                if (diffText) lastDiffText = diffText;

                if (!googleEmail && diffText) {
                  const em = diffText.match(emailRegex);
                  if (em && !em[0].toLowerCase().endsWith('@example.com')) {
                    googleEmail = em[0].toLowerCase();
                  }
                }

                if (diffText) {
                  const diffVal = extractCreditsFromPopupText(diffText);
                  if (diffVal !== null) {
                    credits = diffVal;
                    creditSource = 'avatar-menu-diff';
                    break;
                  }
                }

                // 5b. Check explicit overlay / popover / dialog containers
                const popups = document.querySelectorAll('[role="menu"], [role="dialog"], .cdk-overlay-pane, .cdk-overlay-container, [data-radix-popper-content-wrapper], [aria-modal="true"], [popover], dialog[open], [data-state="open"]');
                for (const pop of popups) {
                  const rect = pop.getBoundingClientRect();
                  if (rect.width < 20 || rect.height < 20) continue;
                  const val = scanDomForCredits(pop, true);
                  if (val !== null) {
                    credits = val;
                    creditSource = 'avatar-menu';
                    break;
                  }
                  if (!lastDiffText) {
                    const pTxt = String(pop.innerText || '').trim();
                    if (pTxt) lastDiffText = pTxt;
                  }
                }
                if (credits !== null) break;

                // 5c. Full body fallback
                const bodyVal = scanDomForCredits(rootEl, false);
                if (bodyVal !== null) {
                  credits = bodyVal;
                  creditSource = 'avatar-menu-body';
                  break;
                }
              }

              if (credits === null && lastDiffText) {
                popupDebugSnippet = lastDiffText.replace(/\\s+/g, ' ').trim().slice(0, 180);
              }
            }
          } catch {}
        }

        const hasComposer = Boolean(document.querySelector('[contenteditable="true"], textarea'));
        const workspaceReady = isFlow && !needsAuth && (hasComposer || /new project|新建项目|project/i.test(lowerText) || Boolean(googleEmail));

        return {
          url,
          title,
          needsAuth,
          authReason,
          googleEmail,
          credits,
          creditSource,
          workspaceReady,
          menuOpened,
          popupDebugSnippet
        };
      })()`
    });

    const val = evalRes?.result?.value;
    if (val && typeof val === 'object') {
      let resolvedCredits = typeof val.credits === 'number' && Number.isFinite(val.credits) ? val.credits : null;
      let source = typeof val.creditSource === 'string' ? val.creditSource : '';
      let debugSnippet = typeof val.popupDebugSnippet === 'string' ? val.popupDebugSnippet : '';

      // If DOM didn't find credits yet, settle any in-flight CDP network reads
      if (resolvedCredits === null && pendingNetworkReads.length > 0) {
        await Promise.race([
          Promise.allSettled(pendingNetworkReads),
          new Promise((r) => setTimeout(r, 450))
        ]);
        if (networkCapturedCredits !== null) {
          resolvedCredits = networkCapturedCredits;
          source = networkCapturedSource || 'cdp-network';
        }
      }

      // If popup was opened and credits are still unread, inspect non-recaptcha child iframes before closing popup
      if (resolvedCredits === null && val.menuOpened) {
        try {
          const frameTreeRes = await client.Page.getFrameTree();
          const childFrames: any[] = [];
          const collectFrames = (node: any) => {
            if (!node) return;
            if (node.childFrames && Array.isArray(node.childFrames)) {
              for (const cf of node.childFrames) {
                childFrames.push(cf.frame);
                collectFrames(cf);
              }
            }
          };
          collectFrames(frameTreeRes?.frameTree);

          for (const frame of childFrames) {
            const fUrl = String(frame?.url || '');
            if (!frame?.id || !fUrl || /recaptcha|about:blank/i.test(fUrl)) continue;
            try {
              const world = await client.Page.createIsolatedWorld({
                frameId: frame.id,
                worldName: 'flow_credit_probe'
              });
              const fEval = await client.Runtime.evaluate({
                contextId: world.executionContextId,
                returnByValue: true,
                expression: `(() => {
                  const t = String(document.body?.innerText || '').trim();
                  return t.slice(0, 6000);
                })()`
              });
              const frameText = String(fEval?.result?.value || '').trim();
              if (frameText) {
                const parsed = extractCreditsFromTextNode(frameText, true);
                if (parsed !== null) {
                  resolvedCredits = parsed;
                  source = 'iframe-popup';
                  break;
                }
                if (!debugSnippet && frameText.length > 2) {
                  debugSnippet = `[iframe] ${frameText.replace(/\s+/g, ' ').slice(0, 160)}`;
                }
              }
            } catch {}
          }
        } catch {}
      }

      // Close opened popup cleanly using real CDP Escape key + DOM fallback
      if (val.menuOpened) {
        try {
          await client.Input.dispatchKeyEvent({
            type: 'keyDown',
            key: 'Escape',
            code: 'Escape',
            windowsVirtualKeyCode: 27,
            nativeVirtualKeyCode: 27
          });
          await client.Input.dispatchKeyEvent({
            type: 'keyUp',
            key: 'Escape',
            code: 'Escape',
            windowsVirtualKeyCode: 27,
            nativeVirtualKeyCode: 27
          });
        } catch {
          try {
            await client.Runtime.evaluate({
              expression: `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }))`
            });
          } catch {}
        }
      }

      const highConfidenceSources = new Set([
        'auth-session',
        'aisandbox-api',
        'trpc',
        'cdp-network',
        'cdp-network-raw',
        'avatar-menu-diff',
        'avatar-menu',
        'iframe-popup',
        'passive-api'
      ]);
      let creditConfidence: 'high' | 'low' | 'none' =
        resolvedCredits === null
          ? 'none'
          : (highConfidenceSources.has(source) ? 'high' : 'low');

      if (resolvedCredits !== null && creditConfidence === 'high') {
        saveObservedCreditsCache(
          port,
          resolvedCredits,
          source || 'probe',
          typeof val.googleEmail === 'string' ? val.googleEmail : null
        );
      } else if (resolvedCredits === null) {
        const cached = loadObservedCreditsCache(port);
        // 本地磁盘缓存仅作为重启后的兜底展示（最长保留 24 小时，低可信度不会误触发 low_credits 停机）
        if (cached && Date.now() - cached.observedAt < 24 * 60 * 60 * 1000) {
          resolvedCredits = cached.credits;
          source = cached.source === 'passive-api' && Date.now() - cached.observedAt < 30 * 60 * 1000
            ? 'passive-api'
            : 'disk-cache';
          creditConfidence = source === 'passive-api' ? 'high' : 'low';
        }
      }

      console.log(
        `[号池探针] port=${port} email=${val.googleEmail || '-'} credits=${resolvedCredits !== null ? resolvedCredits : '未读取'}${source ? ` (${source}/${creditConfidence})` : ''} auth=${val.needsAuth ? '需验证' : '正常'}${resolvedCredits === null && debugSnippet ? ` popup="${debugSnippet}"` : ''}`
      );

      return {
        browserConnected: true,
        workspaceReady: Boolean(val.workspaceReady),
        needsAuth: Boolean(val.needsAuth),
        authReason: typeof val.authReason === 'string' ? val.authReason : '',
        googleEmail: typeof val.googleEmail === 'string' ? val.googleEmail : null,
        credits: resolvedCredits,
        creditConfidence,
        creditSource: source,
        currentUrl: typeof val.url === 'string' ? val.url : String(target.url || ''),
        pageTitle: typeof val.title === 'string' ? val.title : String(target.title || ''),
        probedAt: Date.now()
      };
    }
    return {
      ...fallback,
      browserConnected: true,
      currentUrl: String(target.url || ''),
      pageTitle: String(target.title || '')
    };
  } catch {
    return {
      ...fallback,
      browserConnected: true,
      currentUrl: String(target.url || ''),
      pageTitle: String(target.title || '')
    };
  } finally {
    if (client) {
      try { await client.close(); } catch {}
    }
  }
}

export async function captureFlowScreenshot(options?: {
  port?: number;
  quality?: number;
}): Promise<{
  ok: boolean;
  imageBase64?: string;
  url?: string;
  title?: string;
  capturedAt: number;
  error?: string;
}> {
  const port = options?.port ?? FLOW_CHROME_PORT;
  const quality = Math.max(30, Math.min(90, options?.quality ?? 68));
  let targets: any[] = [];
  try {
    targets = await CDP.List({ host: '127.0.0.1', port });
  } catch {
    return {
      ok: false,
      capturedAt: Date.now(),
      error: `未检测到受控 Chrome (端口 ${port})，请确认已启动 Flow 浏览器`
    };
  }

  const pageTargets = (targets || []).filter((t: any) => t && t.type === 'page' && t.id);
  const target =
    pageTargets.find((t: any) => isFlowPage(String(t.url || ''))) ||
    pageTargets.find((t: any) => /accounts\.google\.com|google\.com\/sorry/i.test(String(t.url || ''))) ||
    pageTargets[0];

  if (!target) {
    return {
      ok: false,
      capturedAt: Date.now(),
      error: 'Chrome 已运行，但未找到可截屏的网页标签页'
    };
  }

  let client: any = null;
  try {
    client = await CDP({ host: '127.0.0.1', target: target.id, port });
    await client.Page.enable();
    const shot = await client.Page.captureScreenshot({
      format: 'jpeg',
      quality
    });
    if (!shot?.data) {
      return { ok: false, capturedAt: Date.now(), error: '浏览器未返回截屏图像' };
    }
    return {
      ok: true,
      imageBase64: shot.data,
      url: String(target.url || ''),
      title: String(target.title || ''),
      capturedAt: Date.now()
    };
  } catch (err: any) {
    return {
      ok: false,
      capturedAt: Date.now(),
      error: `截屏失败: ${err?.message || String(err)}`
    };
  } finally {
    if (client) {
      try { await client.close(); } catch {}
    }
  }
}

