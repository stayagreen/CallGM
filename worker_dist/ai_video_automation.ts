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
import { ensureBrowserLaunched, FLOW_CHROME_PORT, getAutomationConfig } from './automation.js';
import { getFlowDownloadResolution, matchesFlowDownloadOption, type FlowDownloadResolution } from './src/lib/flowVideoDownload.js';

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
export const MAX_FLOW_CONCURRENCY = 3;

export function normalizeFlowConcurrency(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_FLOW_CONCURRENCY;
  return Math.max(1, Math.min(MAX_FLOW_CONCURRENCY, Math.floor(parsed)));
}

export const aiVideoJobProgress = new Map<string, { completed: number; total: number; status: string; message?: string }>();
export const cancelledAiVideoJobs = new Set<string>();

const runningServerAiVideoJobs = new Set<string>();
let lastHeartbeat = Date.now();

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
  onVideo: (file: string) => Promise<void>;
}

async function moveTo(Input: any, rect: RectBox) {
  const point = { x: Math.round(rect.x), y: Math.round(rect.y) };
  await Input.dispatchMouseEvent({ type: 'mouseMoved', ...point });
  return point;
}

async function click(Input: any, rect: RectBox) {
  const point = await moveTo(Input, rect);
  await Input.dispatchMouseEvent({ type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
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
    const localPath = path.join(worker.downloadDirectory, `ref_${randomUUID()}${extension}`);
    await fs.promises.writeFile(localPath, Buffer.from(await response.arrayBuffer()));
    return localPath;
  }
  if (imgUrl.startsWith('http')) {
    try {
      const res = await fetch(imgUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = await res.arrayBuffer();
      const tempPath = path.join(os.tmpdir(), `flow_ref_${Date.now()}_${path.basename(imgUrl.split('?')[0])}`);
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
        const tempPath = path.join(os.tmpdir(), `flow_ref_${Date.now()}_${path.basename(imgUrl)}`);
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

export async function activateFlowDownloadOption(Runtime: any, Input: any, resolution: FlowDownloadResolution, checkCancel: () => void) {
  for (let attempt = 0; attempt < 12; attempt++) {
    checkCancel();
    const response = await Runtime.evaluate({
      expression: `(${flowDownloadMenuItems}).map(({ label }) => label)`,
      returnByValue: true
    });
    const labels: string[] = response.result?.value || [];
    const label = labels.find(text => matchesFlowDownloadOption(text, resolution));
    if (label) {
      checkCancel();
      // Activate the live menu item without moving the pointer off the submenu trigger.
      const selection = await Runtime.evaluate({
        expression: `(() => {
          const match = (${flowDownloadMenuItems}).find(entry => entry.label === ${JSON.stringify(label)});
          if (!match) return null;
          const { item } = match;
          if (item.matches('button, a[href]')) {
            item.focus({ preventScroll: true });
            if (item.isConnected && document.activeElement === item) return 'focused';
            if (!item.isConnected || item.checkVisibility?.({ visibilityProperty: true }) === false) return null;
          }
          item.click();
          return 'clicked';
        })()`,
        returnByValue: true,
        userGesture: true
      });
      if (selection.result?.value === 'focused') {
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await Input.dispatchKeyEvent({ type: 'keyDown', text: '\r', unmodifiedText: '\r', ...enter });
        await Input.dispatchKeyEvent({ type: 'keyUp', ...enter });
        return label;
      }
      if (selection.result?.value === 'clicked') return label;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Flow 未提供可用的 ${resolution} 下载选项，请检查模型和账号权限`);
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

async function readFlowProjects(Runtime: any, projectPath?: string, focusRename = false) {
  const response = await Runtime.evaluate({
    expression: `(() => {
      const targetPath = ${JSON.stringify(projectPath ?? '')};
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
      const hasArchiveTitle = element => (element?.value || element?.textContent || '').trim() === 'Archive';
      const titleInput = document.querySelector('input.editable-text-input');
      const workspaceReady = !!document.querySelector('.ProseMirror[role="textbox"]') &&
        !!document.querySelector('.settings-trigger-button');
      const needsLogin = location.hostname === 'accounts.google.com' || /^(?:sign in|登录)/i.test(document.title);
      const archiveWorkspace = hasArchiveTitle(titleInput) || /^Archive(?:$| [|–—-] )/.test(document.title);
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
        .find(element => element.children.length === 0 && hasArchiveTitle(element) && rect(element));
      let archiveLink = links.find(link => hasArchiveTitle(titleOf(link)) || hasArchiveTitle(link)) ||
        archiveTitle?.closest('a[href*="/project/"]');
      for (let parent = archiveTitle?.parentElement, i = 0; !archiveLink && parent && i < 4; parent = parent.parentElement, i++) {
        const nearbyLinks = parent.querySelectorAll('a[href*="/project/"]');
        if (nearbyLinks.length === 1) archiveLink = nearbyLinks[0];
        if (nearbyLinks.length > 1) break;
      }
      const newProject = buttons(document).find(button => /\\b(?:new project|create project)\\b|新建项目|创建项目|新增项目|新增專案|建立專案/i.test(label(button)) && enabled(button));
      const renameButton = targetCard && buttons(targetCard).find(button =>
        /edit project|rename project|编辑项目|重新命名|重命名|^edit$/i.test(label(button)) && enabled(button));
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
      const action = renameInput || renameButton || (targetPath ? entry : (entry || newProject));
      if (action) action.scrollIntoView({ block: 'nearest' });
      return {
        url: location.href,
        busy,
        archiveEntry: !targetPath && rect(archiveLink || archiveTitle),
        archiveHref: archiveLink?.href,
        targetHref: targetLink?.href,
        targetIsArchive: targetCard && (hasArchiveTitle(titleOf(targetCard)) ||
          Array.from(targetCard.querySelectorAll('.project-title-text, h2, h3, span')).some(hasArchiveTitle)),
        newProject: rect(newProject),
        renameButton: rect(renameButton),
        renameInput: rect(renameInput),
        saveRename: rect(saveRename)
      };
    })()`,
    returnByValue: true
  });
  return response.result?.value;
}

async function waitForFlowProject(Runtime: any, checkCancel: () => void, condition: (state: any) => boolean,
  error: string, projectPath?: string, attempts = 30) {
  for (let i = 0; i < attempts; i++) {
    checkCancel();
    const state = await readFlowProjects(Runtime, projectPath);
    if (state?.needsLogin) throw new Error('请先在 Flow 浏览器中登录 Google 账号');
    if (state?.url && isFlowPage(state.url) && condition(state)) return state;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(error);
}

export async function ensureInArchiveWorkspace(Page: any, Runtime: any, Input: any, checkCancel: () => void) {
  const initial = await readFlowProjects(Runtime);
  if (initial?.needsLogin) throw new Error('请先在 Flow 浏览器中登录 Google 账号');
  if (initial?.url && isFlowPage(initial.url) && initial.workspaceReady && initial.archiveWorkspace) return;
  if (!initial?.url || !isFlowPage(initial.url) || initial.projectPath) {
    await Page.navigate({ url: FLOW_HOME_URL });
  }

  let readyScans = 0;
  const home = await waitForFlowProject(Runtime, checkCancel, state => {
    if (state.archiveEntry) return true;
    readyScans = state.newProject && !state.busy ? readyScans + 1 : 0;
    return readyScans >= 3;
  }, '未能加载 Flow 项目列表或找到新建项目按钮');
  if (home.archiveEntry) {
    if (home.archiveHref && isFlowPage(home.archiveHref)) await Page.navigate({ url: home.archiveHref });
    else await click(Input, home.archiveEntry);
  } else {
    // Click once and remember the new project URL before returning to the list to rename it.
    await click(Input, home.newProject);
    const created = await waitForFlowProject(Runtime, checkCancel, state => !!state.projectPath,
      'Flow 未打开新建的项目');
    await Page.navigate({ url: home.url });
    let card = await waitForFlowProject(Runtime, checkCancel, state => !!state.targetHref &&
      (state.targetIsArchive || !!state.renameButton || !!state.renameInput),
      '在 Flow 项目列表中找不到新建项目的重命名入口', created.projectPath);
    if (!card.targetIsArchive) {
      if (!card.renameInput) await click(Input, card.renameButton);
      await waitForFlowProject(Runtime, checkCancel, state => !!state.renameInput,
        'Flow 未打开项目名称输入框', created.projectPath, 8);
      const field = await readFlowProjects(Runtime, created.projectPath, true);
      if (!field?.renameInput) throw new Error('Flow 项目名称输入框已关闭');
      await Input.insertText({ text: 'Archive' });

      const editing = await readFlowProjects(Runtime, created.projectPath);
      if (editing?.saveRename) {
        await click(Input, editing.saveRename);
      } else {
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await Input.dispatchKeyEvent({ type: 'keyDown', ...enter });
        await Input.dispatchKeyEvent({ type: 'keyUp', ...enter });
      }
      card = await waitForFlowProject(Runtime, checkCancel, state => !!state.targetHref && state.targetIsArchive && !state.renameInput,
        'Flow 未确认 Archive 项目名称', created.projectPath);
    }
    if (!isFlowPage(card.targetHref)) throw new Error('新建的 Archive 项目地址无效');
    await Page.navigate({ url: card.targetHref });
  }

  await waitForFlowProject(Runtime, checkCancel, state => !!state.projectPath && state.workspaceReady,
    '未能加载 Archive 项目编辑器');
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
  await new Promise(r => setTimeout(r, randomInt(750, 1250)));

  // 辅助函数：查找并点击未选中的 mat-button-toggle（使用语言无关的图标或固定数值匹配）
  const selectToggleByKeyword = async (keyword: string, fallbackKeyword?: string) => {
    checkCancel();
    const toggleRes = await Runtime.evaluate({
      expression: `(() => {
        const toggles = Array.from(document.querySelectorAll('.cdk-overlay-container mat-button-toggle'));
        const target = toggles.find(t => {
          const txt = (t.innerText || '').trim();
          return txt.includes(${JSON.stringify(keyword)}) || (${JSON.stringify(fallbackKeyword || '')} && txt.includes(${JSON.stringify(fallbackKeyword || '')}));
        });
        if (!target) return { found: false };
        const isChecked = target.classList.contains('mat-button-toggle-checked');
        if (isChecked) return { found: true, alreadyChecked: true };
        const btn = target.querySelector('button[role="radio"]') || target;
        const r = btn.getBoundingClientRect();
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
  };

  // 2. 切换至「视频」模式 (图标名固定为 videocam，兼容中英文)
  await selectToggleByKeyword('videocam', 'Video');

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
  worker?: WorkerFlowOptions
) {
  if (!imageUrls || imageUrls.length === 0) return;
  checkCancel();

  const pageKeptActive = await Emulation.setFocusEmulationEnabled({ enabled: true }).then(
    () => true,
    (error: Error) => {
      console.warn(`[FlowAI] 无法在后台保持 Flow 页面活跃: ${error.message}`);
      return false;
    }
  );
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
    const ext = path.extname(localPath).toLowerCase();
    let mimeType = 'image/jpeg';
    if (ext === '.png') mimeType = 'image/png';
    else if (ext === '.webp') mimeType = 'image/webp';
    else if (ext === '.gif') mimeType = 'image/gif';

    const base64Data = fs.readFileSync(localPath, 'base64');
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
  beginSubmission: (slotId: string) => Promise<{ beforeCount: number }>;
  claimNewCard: (slotId: string, apiTokens?: string[]) => Promise<{ claimed: boolean; immediateFailure?: string | null; toastError?: string | null }>;
  cancelSubmission: (slotId: string) => Promise<void>;
  attachApiTokens: (slotId: string, tokens: string[]) => Promise<void>;
  inspectSlot: (slotId: string) => Promise<{ status: 'ready' | 'waiting' | 'failed'; failure?: string }>;
  locateSlot: (slotId: string) => Promise<{ status: 'ready' | 'waiting' | 'failed'; tileRect?: RectBox; failure?: string }>;
  openSlotMenu: (slotId: string) => Promise<boolean>;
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
      const mediaKeys = card => Array.from(card.querySelectorAll('video[src], video source[src], img.thumbnail[src], flow-image-tile img[src]'))
        .flatMap(item => {
          try {
            const src = item.getAttribute('src');
            if (!src) return [];
            const url = new URL(src, location.href);
            if (url.protocol !== 'https:' && url.protocol !== 'http:') return [];
            const p = url.hostname === 'flow.google.com' && url.pathname.startsWith('/api/')
              ? url.pathname.split('=')[0] : url.pathname;
            return [url.origin + p];
          } catch { return []; }
        });
      const menuOf = card => videoTile(card)?.querySelector('flow-video-hotbar button.mat-mdc-menu-trigger');
      const failureOf = card => {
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
      const isPureImageCard = card => !!card.querySelector('flow-image-tile') && !videoTile(card);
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
      const knownMedia = new Set();
      const ownedCards = new Set();
      const slots = new Map();
      const pendingSnapshots = new Map();

      for (const c of cards()) {
        baselineCards.add(c);
        for (const key of mediaKeys(c)) knownMedia.add(key);
      }

      const findCardInNode = node => {
        if (!node || node.nodeType !== 1) return null;
        const sel = cardSelector();
        if (node.matches?.(sel)) return node;
        return node.querySelector?.(sel) || null;
      };

      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.type !== 'childList') continue;
          const removedCards = Array.from(record.removedNodes).map(findCardInNode).filter(Boolean);
          const addedCards = Array.from(record.addedNodes).map(findCardInNode).filter(Boolean);
          if (removedCards.length === 1 && addedCards.length === 1) {
            const removed = removedCards[0];
            const inserted = addedCards[0];
            if (!baselineCards.has(inserted) && !ownedCards.has(inserted)) {
              for (const slot of slots.values()) {
                if (slot.card === removed) {
                  ownedCards.delete(removed);
                  slot.card = inserted;
                  slot.detachedAt = 0;
                  inserted.dataset.callgmSlot = slot.id;
                  ownedCards.add(inserted);
                  for (const key of mediaKeys(inserted)) slot.mediaKeys.add(key);
                  break;
                }
              }
            }
          }
        }
        for (const slot of slots.values()) {
          if (slot.card && slot.card.isConnected) {
            for (const key of mediaKeys(slot.card)) slot.mediaKeys.add(key);
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label', 'aria-busy', 'src'] });

      const tryRebindSlot = slot => {
        if (slot.card && slot.card.isConnected) return true;
        const byAttr = Array.from(document.querySelectorAll('[data-callgm-slot]')).find(
          el => el.getAttribute('data-callgm-slot') === slot.id && !baselineCards.has(el)
        );
        if (byAttr && (!ownedCards.has(byAttr) || slot.card === byAttr)) {
          if (slot.card) ownedCards.delete(slot.card);
          slot.card = byAttr;
          slot.detachedAt = 0;
          ownedCards.add(byAttr);
          return true;
        }
        const entries = cards();
        const unownedNew = entries.filter(c => !ownedCards.has(c) && !baselineCards.has(c) && !isPureImageCard(c));
        for (const candidate of unownedNew) {
          const keys = mediaKeys(candidate);
          if (keys.some(k => slot.mediaKeys.has(k))) {
            if (slot.card) ownedCards.delete(slot.card);
            slot.card = candidate;
            slot.detachedAt = 0;
            candidate.dataset.callgmSlot = slot.id;
            ownedCards.add(candidate);
            for (const k of keys) slot.mediaKeys.add(k);
            return true;
          }
          if (slot.apiTokens.size > 0) {
            const hay = keys.join(' ') + ' ' + (candidate.innerHTML || '').slice(0, 6000);
            for (const tok of slot.apiTokens) {
              if (tok && hay.includes(tok)) {
                if (slot.card) ownedCards.delete(slot.card);
                slot.card = candidate;
                slot.detachedAt = 0;
                candidate.dataset.callgmSlot = slot.id;
                ownedCards.add(candidate);
                for (const k of keys) slot.mediaKeys.add(k);
                return true;
              }
            }
          }
        }
        const detachedSlots = Array.from(slots.values()).filter(s => !s.card || !s.card.isConnected);
        if (detachedSlots.length === 1 && detachedSlots[0] === slot && unownedNew.length === 1) {
          const candidate = unownedNew[0];
          if (slot.card) ownedCards.delete(slot.card);
          slot.card = candidate;
          slot.detachedAt = 0;
          candidate.dataset.callgmSlot = slot.id;
          ownedCards.add(candidate);
          for (const k of mediaKeys(candidate)) slot.mediaKeys.add(k);
          return true;
        }
        return false;
      };

      const inspectInternal = slotId => {
        const slot = slots.get(slotId);
        if (!slot) return { status: 'failed', failure: '未找到该任务的 Flow 卡片绑定记录' };
        if (!tryRebindSlot(slot)) {
          if (!slot.detachedAt) slot.detachedAt = Date.now();
          if (Date.now() - slot.detachedAt > 25000) {
            return { status: 'failed', failure: 'Flow 生成卡片已从页面消失（可能被审核拦截或限流）' };
          }
          return { status: 'waiting' };
        }
        for (const key of mediaKeys(slot.card)) slot.mediaKeys.add(key);
        const failure = failureOf(slot.card);
        if (failure) return { status: 'failed', failure };
        if (ready(slot.card)) return { status: 'ready', card: slot.card };
        return { status: 'waiting' };
      };

      return {
        ping() { return true; },
        beginSubmission(slotId) {
          const current = cards();
          for (const c of current) {
            if (!ownedCards.has(c)) {
              baselineCards.add(c);
              for (const k of mediaKeys(c)) knownMedia.add(k);
            }
          }
          pendingSnapshots.set(slotId, new Set(current));
          return { beforeCount: current.length };
        },
        claimNewCard(slotId, apiTokens) {
          const snapshot = pendingSnapshots.get(slotId) || new Set();
          const current = cards();
          const unclaimed = current.filter(c => {
            if (ownedCards.has(c) || baselineCards.has(c) || snapshot.has(c)) return false;
            if (isPureImageCard(c)) return false;
            const keys = mediaKeys(c);
            if (keys.length > 0 && keys.every(k => knownMedia.has(k))) return false;
            return isGenerating(c) || isEmptyVideoPlaceholder(c) || !!failureOf(c) || !!videoTile(c);
          });
          if (unclaimed.length >= 1) {
            const card = unclaimed[0];
            const slot = {
              id: slotId,
              card,
              mediaKeys: new Set(mediaKeys(card)),
              apiTokens: new Set(Array.isArray(apiTokens) ? apiTokens : []),
              detachedAt: 0
            };
            card.dataset.callgmSlot = slotId;
            ownedCards.add(card);
            slots.set(slotId, slot);
            pendingSnapshots.delete(slotId);
            return { claimed: true, immediateFailure: failureOf(card) || null, toastError: null };
          }
          return { claimed: false, immediateFailure: null, toastError: readErrorToast() };
        },
        cancelSubmission(slotId) {
          pendingSnapshots.delete(slotId);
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
        locateSlot(slotId) {
          const res = inspectInternal(slotId);
          if (res.status !== 'ready' || !res.card) {
            return { status: res.status, failure: res.failure };
          }
          res.card.scrollIntoView({ block: 'center' });
          const tile = videoTile(res.card);
          const box = tile?.getBoundingClientRect();
          if (!box || box.width <= 0 || box.height <= 0) return { status: 'waiting' };
          return {
            status: 'ready',
            tileRect: { x: box.left + box.width / 2, y: box.top + box.height / 2, width: box.width, height: box.height }
          };
        },
        openSlotMenu(slotId) {
          const slot = slots.get(slotId);
          if (!slot || !tryRebindSlot(slot)) return false;
          const button = menuOf(slot.card);
          if (!button) return false;
          const box = button.getBoundingClientRect();
          if (button.disabled || button.getAttribute('aria-disabled') === 'true' || box.width <= 0 || box.height <= 0 ||
              button.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return false;
          button.click();
          return true;
        },
        releaseSlot(slotId) {
          pendingSnapshots.delete(slotId);
          const slot = slots.get(slotId);
          if (!slot) return;
          slots.delete(slotId);
          if (slot.card) {
            ownedCards.delete(slot.card);
            baselineCards.add(slot.card);
            for (const k of mediaKeys(slot.card)) knownMedia.add(k);
            try { delete slot.card.dataset.callgmSlot; } catch {}
          }
          for (const k of slot.mediaKeys) knownMedia.add(k);
        },
        dispose() {
          observer.disconnect();
          for (const slot of slots.values()) {
            try { if (slot.card) delete slot.card.dataset.callgmSlot; } catch {}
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
    beginSubmission: (slotId: string) => call('beginSubmission', [slotId]),
    claimNewCard: (slotId: string, apiTokens?: string[]) => call('claimNewCard', [slotId, apiTokens || []]),
    cancelSubmission: async (slotId: string) => { await call('cancelSubmission', [slotId]).catch(() => {}); },
    attachApiTokens: async (slotId: string, tokens: string[]) => { await call('attachApiTokens', [slotId, tokens]).catch(() => {}); },
    inspectSlot: (slotId: string) => call('inspectSlot', [slotId]),
    locateSlot: (slotId: string) => call('locateSlot', [slotId]),
    openSlotMenu: (slotId: string) => call('openSlotMenu', [slotId], true),
    releaseSlot: async (slotId: string) => { await call('releaseSlot', [slotId]).catch(() => {}); },
    dispose: async () => {
      await call('dispose').catch(() => {});
      await Runtime.releaseObject({ objectId }).catch(() => {});
    }
  };
}

class FlowSessionCoordinator {
  readonly port: number;
  readonly slotSemaphore = new DynamicSemaphore();
  readonly uiInteractionLock = new AsyncMutex();
  readonly downloadDirLock = new AsyncMutex();
  private readonly sessionLock = new AsyncMutex();
  private refCount = 0;
  private client: any = null;
  private registry: FlowMultiCardRegistryHandle | null = null;
  private activeSlotIds = new Set<string>();
  private currentCaptureSlotId: string | null = null;
  private captureRequestToSlot = new Map<string, string>();
  private capturedTokens = new Map<string, Set<string>>();

  constructor(port: number) {
    this.port = port;
  }

  get activeSlotsCount() {
    return this.activeSlotIds.size;
  }

  registerActiveSlot(slotId: string) {
    this.activeSlotIds.add(slotId);
  }

  unregisterActiveSlot(slotId: string) {
    this.activeSlotIds.delete(slotId);
    this.capturedTokens.delete(slotId);
  }

  startApiCapture(slotId: string) {
    this.currentCaptureSlotId = slotId;
    if (!this.capturedTokens.has(slotId)) this.capturedTokens.set(slotId, new Set());
  }

  stopApiCapture(slotId: string) {
    if (this.currentCaptureSlotId === slotId) this.currentCaptureSlotId = null;
  }

  getCapturedTokens(slotId: string): string[] {
    return Array.from(this.capturedTokens.get(slotId) || []);
  }

  async acquireSession(worker?: WorkerFlowOptions): Promise<any> {
    return this.sessionLock.runExclusive(async () => {
      if (this.client) {
        try {
          await this.client.Runtime.evaluate({ expression: '1', returnByValue: true });
        } catch {
          try { await this.registry?.dispose(); } catch {}
          try { await this.client.close(); } catch {}
          this.client = null;
          this.registry = null;
        }
      }

      if (!this.client) {
        const launched = await ensureBrowserLaunched({ flow: Boolean(worker) });
        if (!launched) {
          throw new Error('无法启动受控 Chrome 浏览器');
        }

        const targets = await CDP.List({ port: this.port });
        let flowTarget = targets.find((target: any) => target.type === 'page' && isFlowPage(target.url));
        if (!flowTarget) {
          flowTarget = await CDP.New({ url: FLOW_HOME_URL, port: this.port });
          await new Promise(r => setTimeout(r, randomInt(3500, 5500)));
        }

        const client = await CDP({ target: flowTarget.id, port: this.port });
        await client.Network.enable();
        await client.Page.enable();
        await client.Runtime.enable();
        await client.DOM.enable();

        // 监听点击生成期间的 Flow 接口返回，提取唯一 UUID/任务标识作为辅助卡片绑定指纹
        client.Network.responseReceived((params: any) => {
          const slotId = this.currentCaptureSlotId;
          if (!slotId) return;
          const url: string = params?.response?.url || '';
          const mime: string = (params?.response?.mimeType || '').toLowerCase();
          if (
            params?.response?.status >= 200 &&
            params?.response?.status < 300 &&
            (mime.includes('json') || mime.includes('text')) &&
            /(?:flow\.google\.com|aisandbox-pa\.googleapis\.com|labs\.google)/i.test(url) &&
            /(?:generate|video|batch|media|workflow|project|operations)/i.test(url)
          ) {
            this.captureRequestToSlot.set(params.requestId, slotId);
          }
        });

        client.Network.loadingFinished(async (params: any) => {
          const slotId = this.captureRequestToSlot.get(params?.requestId);
          if (!slotId) return;
          this.captureRequestToSlot.delete(params.requestId);
          try {
            const bodyRes = await client.Network.getResponseBody({ requestId: params.requestId });
            const text: string = bodyRes?.body || '';
            if (!text) return;
            const matches = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
            if (matches.length > 0) {
              let bucket = this.capturedTokens.get(slotId);
              if (!bucket) {
                bucket = new Set();
                this.capturedTokens.set(slotId, bucket);
              }
              const uniqueNew: string[] = [];
              for (const tok of matches.slice(0, 12)) {
                if (!bucket.has(tok)) {
                  bucket.add(tok);
                  uniqueNew.push(tok);
                }
              }
              if (uniqueNew.length > 0 && this.registry) {
                await this.registry.attachApiTokens(slotId, uniqueNew).catch(() => {});
              }
            }
          } catch {}
        });

        this.client = client;
        this.registry = null;
      }

      this.refCount++;
      return this.client;
    });
  }

  async ensureRegistry(): Promise<FlowMultiCardRegistryHandle> {
    if (this.registry && (await this.registry.ping())) {
      return this.registry;
    }
    this.registry = await createFlowMultiCardRegistry(this.client.Runtime);
    return this.registry;
  }

  async releaseSession(): Promise<void> {
    await this.sessionLock.runExclusive(async () => {
      this.refCount = Math.max(0, this.refCount - 1);
      if (this.refCount === 0) {
        this.currentCaptureSlotId = null;
        this.captureRequestToSlot.clear();
        this.capturedTokens.clear();
        if (this.registry) {
          await this.registry.dispose().catch(() => {});
          this.registry = null;
        }
        if (this.client) {
          try {
            await this.client.close();
          } catch {}
          this.client = null;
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

/**
 * 批量执行 Flow AI 视频生成任务（支持单账号同项目 2～3 并发流水线：提交串行确认出卡 -> 渲染并发等待 -> 下载串行落盘）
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

  tasks.forEach((t: any) => {
    t.downloadedFiles = [];
    delete t.status;
  });

  const workItems: Array<{ tIdx: number; loopIdx: number; loopCount: number; task: any }> = [];
  for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
    const task = tasks[tIdx];
    const loopCount = Math.max(1, parseInt(task.count) || 1);
    for (let loopIdx = 0; loopIdx < loopCount; loopIdx++) {
      workItems.push({ tIdx, loopIdx, loopCount, task });
    }
  }

  const totalLoops = workItems.length;
  let completedLoops = 0;
  let failedLoops = 0;
  let firstErrorMessage = '';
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
        message = `✅ 已完成 ${completedLoops}/${totalLoops} 个视频生成`;
      }
    }
    aiVideoJobProgress.set(jobId, {
      completed: completedLoops >= totalLoops ? totalLoops : Math.max(0, effectiveCompleted),
      total: totalLoops,
      status: 'running',
      message
    });
  };

  aiVideoJobProgress.set(jobId, {
    completed: 0,
    total: totalLoops,
    status: 'running',
    message: `🚀 正在初始化 Google Flow 视频引擎 (并发数: ${requestedConcurrency})...`
  });

  const checkCancel = () => {
    if (cancelledAiVideoJobs.has(jobId)) {
      throw new Error('CANCELLED');
    }
  };

  const port = worker ? FLOW_CHROME_PORT : 9222;
  const coordinator = getFlowCoordinator(port);
  let sessionAcquired = false;
  let client: any = null;

  try {
    client = await coordinator.acquireSession(worker);
    sessionAcquired = true;

    const { Page, Runtime, Input, Emulation } = client;
    const config = await getAutomationConfig();
    const sysDir = worker?.downloadDirectory ||
      config.systemDownloadsDir ||
      (tasks[0]?.systemConfig && tasks[0].systemConfig.systemDownloadsDir) ||
      path.join(os.homedir(), 'Downloads');
    if (!fs.existsSync(sysDir)) fs.mkdirSync(sysDir, { recursive: true });

    const runWorkItem = async (item: { tIdx: number; loopIdx: number; loopCount: number; task: any }) => {
      const { tIdx, loopIdx, loopCount, task } = item;
      const slotId = `${jobId}_t${tIdx + 1}_l${loopIdx + 1}_${randomUUID().slice(0, 6)}`;
      const stepPrefix = `[AI-VIDEO-${jobId}][Task-${tIdx + 1}][Loop-${loopIdx + 1}/${loopCount}]`;

      const aspectRatio: '16:9' | '9:16' = task.aspectRatio === '9:16' ? '9:16' : '16:9';
      const resolution: '360p' | '720p' = task.resolution === '360p' ? '360p' : '720p';
      const downloadResolution = getFlowDownloadResolution(task.downloadResolution);
      task.downloadResolution = downloadResolution;
      const duration = Math.max(3, Math.min(15, parseInt(task.duration) || 5));

      let releaseSlotSemaphore: (() => void) | null = null;
      let registry: FlowMultiCardRegistryHandle | null = null;
      let claimedInRegistry = false;

      try {
        releaseSlotSemaphore = await coordinator.slotSemaphore.acquire(() => requestedConcurrency, checkCancel);
        coordinator.registerActiveSlot(slotId);
        slotProgressMap.set(slotId, { fraction: 0.03, label: `排队进入提交区...` });
        publishJobProgress();

        // ===== 阶段 1：串行提交（加 uiInteractionLock，确认新占位卡片出现并绑定后立即释放锁） =====
        let immediateFailure: string | null = null;
        await coordinator.uiInteractionLock.runExclusive(async () => {
          checkCancel();
          console.log(`\n${stepPrefix} 🎬 开始提交 AI 视频 (并发槽位 ${coordinator.activeSlotsCount}/${requestedConcurrency}): "${task.prompt}" (${aspectRatio}, ${resolution}, ${duration}s)`);

          try {
            await Page.bringToFront();
          } catch {}

          slotProgressMap.set(slotId, { fraction: 0.06, label: `🌐 正在进入 Flow Archive 项目...` });
          publishJobProgress();

          if (worker) await checkFlowVerification(Runtime);

          // 已有其他槽位在渲染时，避免离开当前 Archive 工作区
          if (coordinator.activeSlotsCount > 1) {
            const wsState = await readFlowProjects(Runtime);
            if (wsState?.needsLogin) throw new Error('请先在 Flow 浏览器中登录 Google 账号');
            if (!wsState?.workspaceReady) {
              await ensureInArchiveWorkspace(Page, Runtime, Input, checkCancel);
            }
          } else {
            await ensureInArchiveWorkspace(Page, Runtime, Input, checkCancel);
          }

          registry = await coordinator.ensureRegistry();

          slotProgressMap.set(slotId, { fraction: 0.14, label: `⚙️ 配置参数 (${aspectRatio} · ${resolution} · ${duration}秒)...` });
          publishJobProgress();
          await configureFlowVideoSettings(Runtime, Input, { aspectRatio, resolution, duration }, checkCancel);

          await clearPromptBox(Runtime, Input);

          if (task.images && task.images.length > 0) {
            slotProgressMap.set(slotId, { fraction: 0.22, label: `🖼️ 上传 ${task.images.length} 张参考图...` });
            publishJobProgress();
            await uploadReferenceImagesToFlow(Emulation, Runtime, task.images, task.serverUrl, checkCancel, worker);
          }

          slotProgressMap.set(slotId, { fraction: 0.30, label: `📋 粘贴提示词并提交...` });
          publishJobProgress();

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
          if (task.prompt) await Input.insertText({ text: task.prompt });
          await new Promise(r => setTimeout(r, randomInt(600, 1000)));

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

          // 提交前锁定快照 + 开启 API ID 捕获
          await registry.beginSubmission(slotId);
          coordinator.startApiCapture(slotId);
          try {
            await click(Input, genBtnRes.result.value.rect);
            console.log(`${stepPrefix} 🚀 已点击生成，等待新任务卡片出现并绑定槽位...`);

            // 必须等待 Flow 明确生成 1 张新的占位卡片并绑定成功，才释放提交锁给下一条并发任务
            let lastToastError: string | null = null;
            for (let waitSpawn = 0; waitSpawn < 36; waitSpawn++) {
              checkCancel();
              await new Promise(r => setTimeout(r, 500));
              const tokens = coordinator.getCapturedTokens(slotId);
              const claim = await registry.claimNewCard(slotId, tokens);
              if (claim.toastError) lastToastError = claim.toastError;
              if (claim.claimed) {
                claimedInRegistry = true;
                immediateFailure = claim.immediateFailure || null;
                console.log(`${stepPrefix} 📌 已锁定专属视频卡片 (${slotId})，释放提交锁供并发任务继续提交`);
                break;
              }
            }
            if (!claimedInRegistry) {
              await registry.cancelSubmission(slotId);
              throw new Error(
                lastToastError
                  ? `Flow 拒绝或未能创建生成卡片：${lastToastError}`
                  : '点击生成后未检测到新的 Flow 任务卡片（可能触发并发上限或限流）'
              );
            }
          } finally {
            coordinator.stopApiCapture(slotId);
          }

          // 适度间隔，降低连续点击触发风控的概率
          await new Promise(r => setTimeout(r, randomInt(1000, 1800)));
        }, checkCancel);

        if (immediateFailure) {
          throw new Error(`Flow 生成失败：${immediateFailure}`);
        }

        // ===== 阶段 2：无锁并发轮询各自绑定的专属视频卡片 =====
        slotProgressMap.set(slotId, { fraction: 0.38, label: `🎬 云端渲染中...` });
        publishJobProgress();

        const maxPollAttempts = 120; // 120 * 4s = 最多等待 8 分钟
        let cardReady = false;

        for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
          checkCancel();
          await new Promise(r => setTimeout(r, 4000));
          checkCancel();

          const miniProgress = Math.min(0.85, 0.38 + (attempt / maxPollAttempts) * 0.47);
          slotProgressMap.set(slotId, { fraction: miniProgress, label: `🎬 渲染中 [${attempt * 4}s]` });
          publishJobProgress();

          const detected = await registry!.inspectSlot(slotId);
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
          throw new Error('等待 Flow 视频渲染超时（8 分钟内未完成）');
        }

        // ===== 阶段 3：串行下载（先锁下载目录 downloadDirLock，短时间获取 uiInteractionLock 触发下载后立刻释放 UI 锁） =====
        const targetUserId = userId || task.userId || 1;
        const userVideoDir = path.join(videoDownloadDir, String(targetUserId));
        const userThumbDir = path.join(videoThumbDir, String(targetUserId));

        let movedVideos: string[] = [];

        await coordinator.downloadDirLock.runExclusive(async () => {
          checkCancel();
          if (!fs.existsSync(sysDir)) fs.mkdirSync(sysDir, { recursive: true });
          await client.send('Page.setDownloadBehavior', {
            behavior: 'allow',
            downloadPath: sysDir
          });

          let clickTime = Date.now();
          let existingDownloads = new Set<string>();

          // 在 UI 锁内定位并点击下载菜单（支持因并发卡片刷新导致菜单被关闭时的自动重试）
          await coordinator.uiInteractionLock.runExclusive(async () => {
            checkCancel();
            if (worker) await checkFlowVerification(Runtime);

            let downloadTriggered = false;
            for (let menuAttempt = 1; menuAttempt <= 3 && !downloadTriggered; menuAttempt++) {
              checkCancel();
              await closeOverlayIfPresent(Runtime, Input);

              const located = await registry!.locateSlot(slotId);
              if (located.status === 'failed') {
                throw new Error(`Flow 生成失败：${located.failure}`);
              }
              if (located.status !== 'ready' || !located.tileRect) {
                await new Promise(r => setTimeout(r, 1000));
                continue;
              }

              await moveTo(Input, located.tileRect);
              await new Promise(r => setTimeout(r, 500));
              checkCancel();
              if (!(await registry!.openSlotMenu(slotId))) {
                await new Promise(r => setTimeout(r, 700));
                continue;
              }

              slotProgressMap.set(slotId, { fraction: 0.89, label: `⬇️ 打开下载菜单...` });
              publishJobProgress();
              await new Promise(r => setTimeout(r, 700));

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
                existingDownloads = new Set(await fs.promises.readdir(sysDir));
                await click(Input, dlMenuItemRes.result.value);
                clickTime = Date.now();
                const selectedLabel = await activateFlowDownloadOption(Runtime, Input, downloadResolution, checkCancel);
                console.log(`${stepPrefix} 已触发 ${downloadResolution} 下载：${selectedLabel.replace(/\s+/g, ' ')}`);
                downloadTriggered = true;
              } else {
                await closeOverlayIfPresent(Runtime, Input);
              }
            }

            if (!downloadTriggered) {
              throw new Error('未能打开本轮视频的下载菜单');
            }
          }, checkCancel);

          // UI 锁已释放，其他并发任务可以继续提交，此时仅独占下载目录监控文件落盘
          slotProgressMap.set(slotId, { fraction: 0.94, label: `⬇️ 等待 ${downloadResolution} 下载落盘...` });
          publishJobProgress();

          movedVideos = await waitForAndMoveVideoDownload(
            clickTime,
            sysDir,
            userVideoDir,
            existingDownloads,
            downloadResolution,
            checkCancel
          );
          if (movedVideos.length === 0) {
            throw new Error(`等待 ${downloadResolution} 视频下载超时，请在 Flow 中查看下载状态`);
          }
        }, checkCancel);

        // ===== 阶段 4：无锁生成缩略图 & 写入视频库 / 回传服务器 =====
        for (const vidFile of movedVideos) {
          const fullVideoPath = path.join(userVideoDir, vidFile);
          const thumbFile = vidFile.replace(/\.[^/.]+$/, '.jpg');
          const fullThumbPath = path.join(userThumbDir, thumbFile);

          if (!worker) await generateVideoThumbnail(fullVideoPath, fullThumbPath);

          const relativePath = `${targetUserId}/${vidFile}`.replace(/\\/g, '/');
          task.downloadedFiles.push(relativePath);

          if (worker) {
            await worker.onVideo(relativePath);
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
      } catch (err: any) {
        const msg = err?.message || String(err);
        failedLoops++;
        taskFailedFlags[tIdx] = true;
        if (!firstErrorMessage) firstErrorMessage = msg;
        if (msg === 'CANCELLED') {
          console.log(`🛑 ${stepPrefix} 任务已手动取消`);
        } else {
          console.error(`❌ ${stepPrefix} 执行异常:`, msg);
        }
        slotProgressMap.delete(slotId);
      } finally {
        if (registry && claimedInRegistry) {
          await registry.releaseSlot(slotId).catch(() => {});
        }
        coordinator.unregisterActiveSlot(slotId);
        if (releaseSlotSemaphore) releaseSlotSemaphore();
      }
    };

    await Promise.all(workItems.map(item => runWorkItem(item)));
  } catch (err: any) {
    const msg = err?.message || String(err);
    failedLoops = Math.max(failedLoops, 1);
    if (!firstErrorMessage) firstErrorMessage = msg;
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
    const requested = Math.max(1, parseInt(t.count) || 1);
    const ok = !taskFailedFlags[idx] && (t.downloadedFiles?.length || 0) >= requested;
    t.status = ok ? 'completed' : 'failed';
  });

  const allCompleted = failedLoops === 0 && completedLoops >= totalLoops && tasks.every((t: any) => t.status === 'completed');
  if (allCompleted) {
    aiVideoJobProgress.set(jobId, {
      completed: totalLoops,
      total: totalLoops,
      status: 'completed',
      message: `✅ 已完成 ${completedLoops}/${totalLoops} 个视频生成`
    });
  } else {
    const finalMsg =
      firstErrorMessage === 'CANCELLED'
        ? '🛑 任务已手动取消'
        : (firstErrorMessage || '部分或全部 AI 视频生成失败').slice(0, 480);
    aiVideoJobProgress.set(jobId, {
      completed: completedLoops,
      total: totalLoops,
      status: 'failed',
      message: finalMsg
    });
  }

  return Array.isArray(input) ? tasks : { ...input, tasks };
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

      // 确保所有生成的视频都已登记在 assets 表 (type = 'video')
      if (resultFiles.length > 0) {
        for (const file of resultFiles) {
          try {
            db.prepare('INSERT OR IGNORE INTO assets (user_id, job_id, type, file_path) VALUES (?, ?, ?, ?)').run(
              taskData.userId || 1,
              jobId,
              'video',
              file.replace(/\\/g, '/')
            );
          } catch (e) {}
        }
      }

      try {
        const currentRow = db.prepare('SELECT status FROM tasks WHERE id = ?').get(jobId) as any;
        const statusToSave = currentRow && currentRow.status === 'paused' ? 'paused' : finalStatus;

        const percent = statusToSave === 'completed' ? 100 : progress?.total
          ? Math.min(99, Math.round(progress.completed / progress.total * 100)) : 0;
        db.prepare(
          'UPDATE tasks SET status = ?, progress = ?, data = ?, result_files = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
        ).run(statusToSave, percent, JSON.stringify(updatedTaskData || taskData), JSON.stringify(resultFiles),
          progress?.status === 'failed' ? progress.message : null, jobId);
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
    }
  };

  setInterval(async () => {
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
        const assignment = db.prepare(`SELECT tasks.status, tasks.worker_id, users.role, users.bound_worker_id
          FROM tasks JOIN users ON users.id = tasks.user_id WHERE tasks.id = ?`).get(jobId) as
          { status: string; worker_id?: string; role: string; bound_worker_id?: string } | undefined;
        if (assignment && (assignment.role !== 'admin' ||
            (assignment.worker_id && assignment.worker_id !== 'local-server-id') ||
            (!isExplicitServerTask && assignment.bound_worker_id && assignment.bound_worker_id !== 'local-server-id') ||
            !['pending', 'running'].includes(assignment.status))) continue;

        runningServerAiVideoJobs.add(jobId);
        void processServerTaskFile(filePath, filename, jobId, taskData);
      }
    } catch (err) {
      console.error('❌ [FlowAI] 监听器异常:', err);
    }
  }, 3000);
}
