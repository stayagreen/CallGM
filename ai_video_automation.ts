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

export const aiVideoJobProgress = new Map<string, { completed: number; total: number; status: string; message?: string }>();
export const cancelledAiVideoJobs = new Set<string>();

let isAiVideoWatcherRunning = false;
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
export async function executeAiVideoBatch(input: any, filename: string, userId?: string | number, worker?: WorkerFlowOptions) {
  const jobId = filename.replace('.json', '');
  const tasks = Array.isArray(input) ? input : (input?.tasks || []);
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return input;
  }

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

  const totalLoops = tasks.reduce((acc: number, t: any) => acc + (parseInt(t.count) || 1), 0);
  let completedLoops = 0;

  aiVideoJobProgress.set(jobId, {
    completed: 0,
    total: totalLoops,
    status: 'running',
    message: '🚀 正在初始化 Google Flow 视频引擎...'
  });

  const checkCancel = () => {
    if (cancelledAiVideoJobs.has(jobId)) {
      throw new Error('CANCELLED');
    }
  };

  const port = worker ? FLOW_CHROME_PORT : 9222;
  const launched = await ensureBrowserLaunched({ flow: Boolean(worker) });
  if (!launched) {
    tasks.forEach((t: any) => (t.status = 'failed'));
    aiVideoJobProgress.set(jobId, {
      completed: 0,
      total: totalLoops,
      status: 'failed',
      message: '❌ 无法启动受控 Chrome 浏览器'
    });
    return input;
  }

  let client: any = null;
  let videoTracker: Awaited<ReturnType<typeof trackFlowVideoGeneration>> | undefined;

  try {
    // 优先复用已打开的 Flow 标签页
    const targets = await CDP.List({ port });
    let flowTarget = targets.find((target: any) => target.type === 'page' && isFlowPage(target.url));
    if (!flowTarget) {
      flowTarget = await CDP.New({ url: FLOW_HOME_URL, port });
      await new Promise(r => setTimeout(r, randomInt(3500, 5500)));
    }

    client = await CDP({ target: flowTarget.id, port });
    const { Page, Runtime, Input, Network, DOM, Emulation } = client;

    await Network.enable();
    await Page.enable();
    await Runtime.enable();
    await DOM.enable();

    try {
      await Page.bringToFront();
    } catch (e) {}

    // 配置下载目录
    const config = await getAutomationConfig();
    const sysDir = worker?.downloadDirectory ||
      config.systemDownloadsDir ||
      (tasks[0]?.systemConfig && tasks[0].systemConfig.systemDownloadsDir) ||
      path.join(os.homedir(), 'Downloads');
    if (!fs.existsSync(sysDir)) fs.mkdirSync(sysDir, { recursive: true });

    await client.send('Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: sysDir
    });

    for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
      const task = tasks[tIdx];
      checkCancel();
      if (!task.downloadedFiles) task.downloadedFiles = [];

      const loopCount = Math.max(1, parseInt(task.count) || 1);
      const aspectRatio: '16:9' | '9:16' = task.aspectRatio === '9:16' ? '9:16' : '16:9';
      const resolution: '360p' | '720p' = task.resolution === '360p' ? '360p' : '720p';
      const downloadResolution = getFlowDownloadResolution(task.downloadResolution);
      task.downloadResolution = downloadResolution;
      const duration = Math.max(3, Math.min(15, parseInt(task.duration) || 5));

      for (let i = 0; i < loopCount; i++) {
        checkCancel();
        const stepPrefix = `[AI-VIDEO-${jobId}][Task-${tIdx + 1}][Loop-${i + 1}/${loopCount}]`;
        console.log(`\n${stepPrefix} 🎬 开始生成 AI 视频: "${task.prompt}" (${aspectRatio}, ${resolution}, ${duration}s)`);

        aiVideoJobProgress.set(jobId, {
          completed: completedLoops + 0.05,
          total: totalLoops,
          status: 'running',
          message: `🌐 正在进入 Flow Archive 项目 [${completedLoops + 1}/${totalLoops}]...`
        });

        // 1. 确保进入 Archive 项目工作区
        if (worker) await checkFlowVerification(Runtime);
        await ensureInArchiveWorkspace(Page, Runtime, Input, checkCancel);

        // 2. 配置视频比例、分辨率、时长等参数
        aiVideoJobProgress.set(jobId, {
          completed: completedLoops + 0.12,
          total: totalLoops,
          status: 'running',
          message: `⚙️ 正在配置视频参数 (${aspectRatio} · ${resolution} · ${duration}秒)...`
        });
        await configureFlowVideoSettings(Runtime, Input, { aspectRatio, resolution, duration }, checkCancel);

        // 3. 清理提示框残留内容并上传参考图
        await clearPromptBox(Runtime, Input);

        if (task.images && task.images.length > 0) {
          aiVideoJobProgress.set(jobId, {
            completed: completedLoops + 0.2,
            total: totalLoops,
            status: 'running',
            message: `🖼️ 正在上传 ${task.images.length} 张参考图...`
          });
          await uploadReferenceImagesToFlow(Emulation, Runtime, task.images, task.serverUrl, checkCancel, worker);
        }

        // 4. 聚焦提示框并直接一次性粘贴提示词
        aiVideoJobProgress.set(jobId, {
          completed: completedLoops + 0.3,
          total: totalLoops,
          status: 'running',
          message: `📋 正在粘贴提示词...`
        });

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
        await new Promise(r => setTimeout(r, randomInt(600, 1100)));

        // 6. 点击「开始生成」按钮 (.generate-icon-button)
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

        videoTracker = await trackFlowVideoGeneration(Runtime);
        await click(Input, genBtnRes.result.value.rect);
        console.log(`${stepPrefix} 🚀 已触发视频生成，正在等待 Flow 渲染完成...`);

        aiVideoJobProgress.set(jobId, {
          completed: completedLoops + 0.38,
          total: totalLoops,
          status: 'running',
          message: `🎬 视频生成中，请稍候...`
        });

        let newVideoDownloaded = false;
        const maxPollAttempts = 120; // 120 * 4s = 最多等待 8 分钟

        for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
          checkCancel();
          await new Promise(r => setTimeout(r, 4000));
          checkCancel();
          if (worker) await checkFlowVerification(Runtime);

          const miniProgress = Math.min(0.85, 0.38 + (attempt / maxPollAttempts) * 0.47);
          aiVideoJobProgress.set(jobId, {
            completed: completedLoops + miniProgress,
            total: totalLoops,
            status: 'running',
            message: `🎬 AI 视频渲染中 [${attempt * 4}s]...`
          });

          const detected = await videoTracker.locate();
          if (detected.status === 'failed') {
            throw new Error(`Flow 生成失败：${detected.failure}`);
          }
          if (detected.status === 'ambiguous') {
            throw new Error(`Flow 显示 ${detected.readyCount} 条不同的新增视频，无法确认下载目标`);
          }
          if (detected.status === 'ready' && detected.tileRect) {
            await moveTo(Input, detected.tileRect);
            await new Promise(r => setTimeout(r, 500));
            checkCancel();
            if (!(await videoTracker.openMenu())) continue;

            console.log(`${stepPrefix} ✅ 已定位本轮生成的视频，正在打开下载菜单...`);
            aiVideoJobProgress.set(jobId, {
              completed: completedLoops + 0.88,
              total: totalLoops,
              status: 'running',
              message: '⬇️ 正在打开本轮视频的下载菜单...'
            });
            await new Promise(r => setTimeout(r, 700));

            // 7.2 在弹出的菜单中定位 download (下载 / Download) 菜单项并悬停/点击展开分辨率子菜单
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
              const existingDownloads = new Set(await fs.promises.readdir(sysDir));
              await click(Input, dlMenuItemRes.result.value);
              const clickTime = Date.now();
              const selectedLabel = await activateFlowDownloadOption(Runtime, Input, downloadResolution, checkCancel);
              console.log(`${stepPrefix} 已触发 ${downloadResolution} 下载：${selectedLabel.replace(/\s+/g, ' ')}`);

              aiVideoJobProgress.set(jobId, {
                completed: completedLoops + 0.93,
                total: totalLoops,
                status: 'running',
                message: `⬇️ 正在等待 Flow 下载 ${downloadResolution}，完成后将写入视频库...`
              });

              // 7.4 等待视频文件下载落盘并移入 download/videos/{userId}/
              const targetUserId = userId || task.userId || 1;
              const userVideoDir = path.join(videoDownloadDir, String(targetUserId));
              const userThumbDir = path.join(videoThumbDir, String(targetUserId));

              const movedVideos = await waitForAndMoveVideoDownload(clickTime, sysDir, userVideoDir, existingDownloads, downloadResolution, checkCancel);
              if (movedVideos.length > 0) {
                for (const vidFile of movedVideos) {
                  const fullVideoPath = path.join(userVideoDir, vidFile);
                  const thumbFile = vidFile.replace(/\.[^/.]+$/, '.jpg');
                  const fullThumbPath = path.join(userThumbDir, thumbFile);

                  if (!worker) await generateVideoThumbnail(fullVideoPath, fullThumbPath);

                  const relativePath = `${targetUserId}/${vidFile}`.replace(/\\/g, '/');
                  task.downloadedFiles.push(relativePath);

                  // 实时登记到 assets 表 (type = 'video')，使其立即进入本地视频库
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

                task.status = 'completed';
                newVideoDownloaded = true;
                break;
              } else {
                throw new Error(`等待 ${downloadResolution} 视频下载超时，请在 Flow 中查看下载状态`);
              }
            } else {
              await closeOverlayIfPresent(Runtime, Input);
            }
          }
        }

        await videoTracker.dispose();
        videoTracker = undefined;
        if (!newVideoDownloaded) {
          throw new Error('未能确认本轮 Flow 视频已生成并可下载');
        }

        completedLoops++;
        aiVideoJobProgress.set(jobId, {
          completed: completedLoops,
          total: totalLoops,
          status: completedLoops >= totalLoops ? 'completed' : 'running',
          message: `✅ 已完成 ${completedLoops}/${totalLoops} 个视频生成`
        });
      }
    }
  } catch (err: any) {
    const msg = err.message || String(err);
    if (msg === 'CANCELLED') {
      console.log(`🛑 [AI-VIDEO-${jobId}] 任务已被手动暂停或取消`);
      aiVideoJobProgress.set(jobId, {
        completed: completedLoops,
        total: totalLoops,
        status: 'failed',
        message: '🛑 任务已手动取消'
      });
    } else {
      console.error(`❌ [AI-VIDEO-${jobId}] 执行异常:`, msg);
      aiVideoJobProgress.set(jobId, {
        completed: completedLoops,
        total: totalLoops,
        status: 'failed',
        message: msg.slice(0, 480)
      });
    }
    tasks.forEach((t: any) => {
      const requested = Math.max(1, parseInt(t.count) || 1);
      if (t.status !== 'completed' || (t.downloadedFiles?.length || 0) < requested) t.status = 'failed';
    });
  } finally {
    await videoTracker?.dispose();
    cancelledAiVideoJobs.delete(jobId);
    // 断开调试连接，保留 Flow 标签页
    if (client) {
      try {
        await client.close();
      } catch (e) {}
    }
  }

  return Array.isArray(input) ? tasks : { ...input, tasks };
}

/**
 * 启动 AI 视频任务目录监听器 (task_ai_video)
 */
export function startAiVideoAutomationWatcher() {
  console.log('🎬 Google Flow AI 视频自动化引擎已启动，监听目录:', aiVideoTaskDir);

  setInterval(async () => {
    if (isAiVideoWatcherRunning) return;
    isAiVideoWatcherRunning = true;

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
        const taskData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        const isExplicitServerTask = taskData?.executionTarget === 'server';
        const assignment = db.prepare(`SELECT tasks.status, tasks.worker_id, users.role, users.bound_worker_id
          FROM tasks JOIN users ON users.id = tasks.user_id WHERE tasks.id = ?`).get(jobId) as
          { status: string; worker_id?: string; role: string; bound_worker_id?: string } | undefined;
        if (assignment && (assignment.role !== 'admin' ||
            (assignment.worker_id && assignment.worker_id !== 'local-server-id') ||
            (!isExplicitServerTask && assignment.bound_worker_id && assignment.bound_worker_id !== 'local-server-id') ||
            !['pending', 'running'].includes(assignment.status))) continue;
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
      }
    } catch (err) {
      console.error('❌ [FlowAI] 监听器异常:', err);
    } finally {
      isAiVideoWatcherRunning = false;
    }
  }, 3000);
}
