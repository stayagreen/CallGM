process.env.TZ = 'Asia/Shanghai';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import CDP from 'chrome-remote-interface';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import db from './src/db/db.js';
import { ensureBrowserLaunched, getAutomationConfig } from './automation.js';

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

// 记忆鼠标当前所在坐标，避免每次移动都从固定左上角瞬移，降低 reCAPTCHA v3 异常行为评分
let lastMousePos = {
  x: 450 + Math.floor(Math.random() * 200),
  y: 380 + Math.floor(Math.random() * 160)
};

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function randomInt(min: number, max: number): number {
  return Math.floor(randomBetween(min, max + 1));
}

interface RectBox {
  x: number;
  y: number;
  width?: number;
  height?: number;
}

/**
 * 三次贝塞尔曲线 + Ease-In-Out 变速 + 生理微抖动 (模拟真人鼠标轨迹)
 */
function getHumanBezierPath(start: { x: number; y: number }, end: { x: number; y: number }) {
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const steps = Math.max(14, Math.min(42, Math.floor(dist / 18) + randomInt(4, 10)));

  const spread = Math.min(140, Math.max(25, dist * 0.25));
  const cp1 = {
    x: start.x + (end.x - start.x) * randomBetween(0.2, 0.45) + randomBetween(-spread, spread),
    y: start.y + (end.y - start.y) * randomBetween(0.2, 0.45) + randomBetween(-spread, spread)
  };
  const cp2 = {
    x: start.x + (end.x - start.x) * randomBetween(0.55, 0.85) + randomBetween(-spread * 0.6, spread * 0.6),
    y: start.y + (end.y - start.y) * randomBetween(0.55, 0.85) + randomBetween(-spread * 0.6, spread * 0.6)
  };

  const points: { x: number; y: number; delay: number }[] = [];
  for (let i = 1; i <= steps; i++) {
    const rawT = i / steps;
    // Ease-in-out 映射：起步加速，接近目标减速
    const t = rawT < 0.5 ? 2 * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 2) / 2;
    const u = 1 - t;

    let x = u * u * u * start.x + 3 * u * u * t * cp1.x + 3 * u * t * t * cp2.x + t * t * t * end.x;
    let y = u * u * u * start.y + 3 * u * u * t * cp1.y + 3 * u * t * t * cp2.y + t * t * t * end.y;

    // 接近终点前加入 ±1.5px 生理微抖动
    if (i < steps - 2) {
      x += randomBetween(-1.5, 1.5);
      y += randomBetween(-1.5, 1.5);
    }

    // 末端减速停顿略长
    const delay = rawT > 0.8 ? randomInt(12, 22) : randomInt(6, 14);
    points.push({ x: Math.round(x), y: Math.round(y), delay });
  }
  return points;
}

/**
 * 计算目标矩形内的随机安全落点（避免每次点击死中心点）
 */
function pickTargetPoint(rect: RectBox): { x: number; y: number } {
  const w = rect.width || 10;
  const h = rect.height || 10;
  const offsetX = w > 12 ? randomBetween(-w * 0.2, w * 0.2) : randomBetween(-2, 2);
  const offsetY = h > 12 ? randomBetween(-h * 0.2, h * 0.2) : randomBetween(-2, 2);
  return {
    x: Math.max(2, Math.round(rect.x + offsetX)),
    y: Math.max(2, Math.round(rect.y + offsetY))
  };
}

/**
 * 拟真平滑移动鼠标到目标区域
 */
async function humanMoveTo(Input: any, rect: RectBox): Promise<{ x: number; y: number }> {
  const target = pickTargetPoint(rect);
  const pathPoints = getHumanBezierPath(lastMousePos, target);
  for (const pt of pathPoints) {
    await Input.dispatchMouseEvent({ type: 'mouseMoved', x: pt.x, y: pt.y });
    await new Promise(r => setTimeout(r, pt.delay));
  }
  lastMousePos = { x: target.x, y: target.y };
  return target;
}

/**
 * 100% 原生可信物理点击 (event.isTrusted === true)
 */
async function humanClick(Input: any, rect: RectBox): Promise<{ x: number; y: number }> {
  const pt = await humanMoveTo(Input, rect);
  // 悬停确认延迟
  await new Promise(r => setTimeout(r, randomInt(120, 310)));
  await Input.dispatchMouseEvent({ type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  await new Promise(r => setTimeout(r, randomInt(48, 115)));
  await Input.dispatchMouseEvent({ type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  await new Promise(r => setTimeout(r, randomInt(150, 320)));
  return pt;
}

/**
 * 直接一次性粘贴注入提示词 (模拟真人复制粘贴动作)
 */
async function humanPasteText(Input: any, text: string, checkCancel?: () => void) {
  if (checkCancel) checkCancel();
  if (!text) return;
  await new Promise(r => setTimeout(r, randomInt(150, 320)));
  await Input.insertText({ text });
  await new Promise(r => setTimeout(r, randomInt(250, 500)));
}

/**
 * 等待视频生成期间的微活跃模拟（轻微游走鼠标或微滚轮），维持页面自然活跃度
 */
async function simulateHumanIdlePresence(Input: any) {
  const nextX = Math.max(120, Math.min(1100, lastMousePos.x + randomInt(-140, 140)));
  const nextY = Math.max(120, Math.min(720, lastMousePos.y + randomInt(-100, 100)));
  await humanMoveTo(Input, { x: nextX, y: nextY, width: 16, height: 16 });

  if (Math.random() > 0.5) {
    const deltaY = randomInt(40, 110) * (Math.random() > 0.5 ? 1 : -1);
    try {
      await Input.dispatchMouseEvent({
        type: 'mouseWheel',
        x: lastMousePos.x,
        y: lastMousePos.y,
        deltaX: 0,
        deltaY
      });
    } catch (e) {}
  }
}

/**
 * 解析本地参考图路径（兼容 /uploads/、/downloads/ 及远程主节点拉取）
 */
async function resolveReferenceImagePath(imgUrl: string, serverUrl?: string): Promise<string> {
  if (!imgUrl) return '';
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
async function generateVideoThumbnail(videoFullPath: string, thumbFullPath: string) {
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
  maxWaitSeconds: number = 90,
  checkCancel?: () => void
): Promise<string[]> {
  console.log(`[FlowAI-下载监控] 正在监听下载目录: ${systemDownloadsDir} -> ${userVideoDownloadDir}`);
  let attempts = 0;
  const movedFiles: string[] = [];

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
        if (file === '.DS_Store' || file === 'desktop.ini' || file.startsWith('.')) continue;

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

        if (!file.match(/\.(mp4|webm|mov)$/i)) continue;

        const fp = path.join(systemDownloadsDir, file);
        try {
          const stat = fs.statSync(fp);
          if (stat.size < 1024) continue; // 忽略尚未写入完成的空文件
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

      if (newestFile && newestTime > clickTime - 25000) {
        console.log(`[FlowAI-下载监控] ✅ 检测到新下载的视频文件: ${newestFile}`);
        await new Promise(r => setTimeout(r, 2500)); // 等待文件句柄释放

        const oldPath = path.join(systemDownloadsDir, newestFile);
        const ext = path.extname(newestFile) || '.mp4';
        const targetFilename = `flow_video_${Date.now()}_${randomInt(100, 999)}${ext}`;
        const newPath = path.join(userVideoDownloadDir, targetFilename);

        if (fs.existsSync(oldPath)) {
          try {
            fs.renameSync(oldPath, newPath);
          } catch (e) {
            fs.copyFileSync(oldPath, newPath);
            fs.unlinkSync(oldPath);
          }
          console.log(`[FlowAI-下载监控] 📦 视频已移入视频库目录: ${newPath}`);
          movedFiles.push(targetFilename);
          return movedFiles;
        }
      }
    } catch (err: any) {
      console.warn(`[FlowAI-下载监控] 扫描异常: ${err.message}`);
    }
  }

  return movedFiles;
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
    await humanClick(Input, backdropRes.result.value);
    await new Promise(r => setTimeout(r, randomInt(350, 650)));
  }
}

/**
 * 确保当前标签页已打开 Google Flow 并进入 Archive 项目工作区
 */
async function ensureInArchiveWorkspace(Page: any, Runtime: any, Input: any, checkCancel: () => void): Promise<boolean> {
  for (let round = 0; round < 3; round++) {
    checkCancel();

    // 检查是否已经在 Archive 项目工作区且输入框已就绪
    const workspaceCheck = await Runtime.evaluate({
      expression: `(() => {
        const hasEditor = !!document.querySelector('.ProseMirror[role="textbox"]');
        const hasSettings = !!document.querySelector('.settings-trigger-button');
        const titleInput = document.querySelector('input.editable-text-input');
        const isArchive = (titleInput && titleInput.value && titleInput.value.trim() === 'Archive') || document.title.includes('Archive');
        return { hasEditor, hasSettings, isArchive, url: location.href, title: document.title };
      })()`,
      returnByValue: true
    });

    const state = workspaceCheck.result?.value;
    if (state?.hasEditor && state?.hasSettings && state?.isArchive) {
      console.log(`[FlowAI] ✅ 当前已处于 Archive 项目工作区 (${state.url})`);
      return true;
    }

    // 如果不在 Flow 域名下，或者在其他项目中，先导航至 Flow 首页
    if (!state?.url?.includes('flow.google.com') || (state?.url?.includes('/project/') && !state?.isArchive)) {
      console.log(`[FlowAI] 🌐 正在导航至 https://flow.google.com/ ...`);
      await Page.navigate({ url: 'https://flow.google.com/' });
      await new Promise(r => setTimeout(r, randomInt(4000, 6000)));
    }

    // 等待项目列表或工作区加载完成
    let foundArchiveCard: RectBox | null = null;
    for (let wait = 0; wait < 35; wait++) {
      checkCancel();

      const scanRes = await Runtime.evaluate({
        expression: `(() => {
          // 1. 检查是否已经直接进入了 Archive 工作区
          const hasEditor = !!document.querySelector('.ProseMirror[role="textbox"]');
          const hasSettings = !!document.querySelector('.settings-trigger-button');
          const titleInput = document.querySelector('input.editable-text-input');
          const isArchive = (titleInput && titleInput.value && titleInput.value.trim() === 'Archive') || document.title.includes('Archive');
          if (hasEditor && hasSettings && isArchive) {
            return { status: 'in_workspace' };
          }

          // 2. 检查是否处于 Google 登录拦截页
          if (
            location.href.includes('accounts.google.com') ||
            document.title.includes('Sign in') ||
            document.title.includes('登录')
          ) {
            return { status: 'need_login' };
          }

          // 3. 在首页项目列表中查找名为 Archive 的项目卡片
          const titleEls = Array.from(document.querySelectorAll('.project-title-text, span, div, h2, h3')).filter(el => {
            return el.children.length === 0 && (el.textContent || '').trim() === 'Archive';
          });

          for (const el of titleEls) {
            let cur = el;
            let link = null;
            for (let i = 0; i < 6 && cur; i++) {
              link = cur.querySelector && cur.querySelector('a[href*="/project/"]');
              if (link) break;
              cur = cur.parentElement;
            }
            const targetEl = link || el;
            const r = targetEl.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              return {
                status: 'found_archive_card',
                rect: { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }
              };
            }
          }

          return { status: 'waiting' };
        })()`,
        returnByValue: true
      });

      const val = scanRes.result?.value;
      if (val?.status === 'in_workspace') {
        return true;
      }
      if (val?.status === 'need_login') {
        throw new Error('检测到 Google Flow 未登录，请在受控 Chrome 浏览器中登录 Google 账号');
      }
      if (val?.status === 'found_archive_card' && val.rect) {
        foundArchiveCard = val.rect;
        break;
      }

      await new Promise(r => setTimeout(r, 1000));
    }

    if (foundArchiveCard) {
      console.log(`[FlowAI] 🖱️ 已定位 Archive 项目卡片，正在执行拟真点击进入...`);
      await humanClick(Input, foundArchiveCard);

      // 等待 Archive 工作区加载完毕（"正在加载" / "Loading" 消失且输入框就绪）
      for (let wait = 0; wait < 45; wait++) {
        checkCancel();
        const readyRes = await Runtime.evaluate({
          expression: `(() => {
            const hasEditor = !!document.querySelector('.ProseMirror[role="textbox"]');
            const hasSettings = !!document.querySelector('.settings-trigger-button');
            const bodyText = document.body.innerText || '';
            const isLoading = bodyText.includes('正在加载') || bodyText.includes('Loading...');
            return { ready: hasEditor && hasSettings && !isLoading };
          })()`,
          returnByValue: true
        });
        if (readyRes.result?.value?.ready) {
          await new Promise(r => setTimeout(r, randomInt(1200, 2200)));
          console.log(`[FlowAI] 🎉 成功进入 Archive 工作区且编辑器已就绪！`);
          return true;
        }
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }

  return false;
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

  await humanClick(Input, triggerRes.result.value);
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
      await humanClick(Input, info.rect);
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
      const targetY = Math.round(trackInfo.y + randomBetween(-2, 2));
      await humanClick(Input, { x: targetX, y: targetY, width: 8, height: 8 });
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
    await humanClick(Input, clearBtnRes.result.value);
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
    await humanClick(Input, editorRes.result.value.rect);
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
 * 直接在输入框中粘贴参考图片，并检测 flow-ingredient-chip 上传完成状态 (aria-busy="false" 且 img.chip-image 加载完毕)
 */
async function uploadReferenceImagesToFlow(
  _Page: any,
  Runtime: any,
  Input: any,
  _DOM: any,
  imageUrls: string[],
  serverUrl: string | undefined,
  checkCancel: () => void
) {
  if (!imageUrls || imageUrls.length === 0) return;

  // 先点击聚焦 .ProseMirror 输入框
  const editorRectRes = await Runtime.evaluate({
    expression: `(() => {
      const el = document.querySelector('.ProseMirror[role="textbox"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + Math.min(80, r.width / 3), y: r.top + r.height / 2, width: Math.min(120, r.width / 2), height: r.height };
    })()`,
    returnByValue: true
  });

  if (editorRectRes.result?.value) {
    await humanClick(Input, editorRectRes.result.value);
  }

  let expectedChipCount = 0;

  for (const imgUrl of imageUrls) {
    checkCancel();
    const localPath = await resolveReferenceImagePath(imgUrl, serverUrl);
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
          el.focus();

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
export async function executeAiVideoBatch(input: any, filename: string, userId?: string | number) {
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

  const launched = await ensureBrowserLaunched();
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

  try {
    // 优先复用已打开的 flow.google.com 标签页，避免频繁新建和关闭标签页触发 reCAPTCHA 风控
    const targets = await CDP.List({ port: 9222 });
    let flowTarget = targets.find(
      (t: any) => t.type === 'page' && (t.url.includes('flow.google.com') || t.url.includes('labs.google'))
    );
    if (!flowTarget) {
      flowTarget = await CDP.New({ url: 'https://flow.google.com/', port: 9222 });
      await new Promise(r => setTimeout(r, randomInt(3500, 5500)));
    }

    client = await CDP({ target: flowTarget.id, port: 9222 });
    const { Page, Runtime, Input, Network, DOM } = client;

    await Network.enable();
    await Page.enable();
    await Runtime.enable();
    await DOM.enable();

    try {
      await Page.bringToFront();
    } catch (e) {}

    // 配置下载目录（注意：绝不调用 Emulation.setDeviceMetricsOverride，保护原生窗口指纹）
    const config = await getAutomationConfig();
    const sysDir =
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
        const inArchive = await ensureInArchiveWorkspace(Page, Runtime, Input, checkCancel);
        if (!inArchive) {
          throw new Error('未能找到或进入 Flow 中的 Archive 项目，请确认账号下存在 Archive 项目');
        }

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
          await uploadReferenceImagesToFlow(Page, Runtime, Input, DOM, task.images, task.serverUrl, checkCancel);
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

        await humanClick(Input, editorRectRes.result.value);
        await humanPasteText(Input, task.prompt || '', checkCancel);
        await new Promise(r => setTimeout(r, randomInt(600, 1100)));

        // 5. 记录生成前页面已有的视频卡片快照
        const beforeSnapshotRes = await Runtime.evaluate({
          expression: `(() => {
            const tiles = Array.from(document.querySelectorAll('flow-video-tile'));
            const srcs = tiles.map(t => {
              const img = t.querySelector('img.thumbnail');
              return img ? img.getAttribute('src') || '' : '';
            }).filter(Boolean);
            return { count: tiles.length, srcs };
          })()`,
          returnByValue: true
        });
        const beforeSrcs: string[] = beforeSnapshotRes.result?.value?.srcs || [];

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

        await humanClick(Input, genBtnRes.result.value.rect);
        console.log(`${stepPrefix} 🚀 已触发视频生成，正在等待 Flow 渲染完成...`);

        aiVideoJobProgress.set(jobId, {
          completed: completedLoops + 0.38,
          total: totalLoops,
          status: 'running',
          message: `🎬 视频生成中，请稍候...`
        });

        // 7. 循环监控新生成的 <flow-video-tile> 就绪
        // 重要：生成刚开始后，等待至少 5 秒让新卡片挂载到 DOM
        await new Promise(r => setTimeout(r, 5000));

        let newVideoDownloaded = false;
        const maxPollAttempts = 120; // 120 * 4s = 最多等待 8 分钟

        for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
          checkCancel();
          await new Promise(r => setTimeout(r, 4000));
          checkCancel();

          // 每隔 5 次轮询进行一次微活跃鼠标游走，防止页面休眠并维持真人行为特征
          if (attempt % 5 === 0) {
            await simulateHumanIdlePresence(Input);
          }

          const miniProgress = Math.min(0.85, 0.38 + (attempt / maxPollAttempts) * 0.47);
          aiVideoJobProgress.set(jobId, {
            completed: completedLoops + miniProgress,
            total: totalLoops,
            status: 'running',
            message: `🎬 AI 视频渲染中 [${attempt * 4}s]...`
          });

          // 检测是否有新的 flow-video-tile 生成完毕（拥有新的 img.thumbnail src 且带有 more_vert 菜单按钮）
          const detectNewVideoRes = await Runtime.evaluate({
            expression: `(() => {
              const knownSrcs = new Set(${JSON.stringify(beforeSrcs)});
              const tiles = Array.from(document.querySelectorAll('flow-video-tile'));

              for (const tile of tiles) {
                const img = tile.querySelector('img.thumbnail');
                const src = img ? (img.getAttribute('src') || '') : '';
                if (!src || knownSrcs.has(src)) continue;

                // 确保图片已加载且不是加载占位中
                if (!img.complete || img.naturalWidth === 0) continue;

                const menuBtn = tile.querySelector('flow-video-hotbar button.mat-mdc-menu-trigger');
                if (!menuBtn) continue;

                tile.scrollIntoView({ block: 'center', behavior: 'smooth' });
                const tileRect = tile.getBoundingClientRect();
                const btnRect = menuBtn.getBoundingClientRect();

                if (tileRect.width > 0 && tileRect.height > 0) {
                  return {
                    found: true,
                    src,
                    tileRect: { x: tileRect.left + tileRect.width / 2, y: tileRect.top + tileRect.height / 2, width: tileRect.width, height: tileRect.height },
                    menuBtnRect: { x: btnRect.left + btnRect.width / 2, y: btnRect.top + btnRect.height / 2, width: Math.max(16, btnRect.width), height: Math.max(16, btnRect.height) }
                  };
                }
              }
              return { found: false };
            })()`,
            returnByValue: true
          });

          const detected = detectNewVideoRes.result?.value;
          if (detected?.found) {
            console.log(`${stepPrefix} ✅ 检测到新视频渲染完成！准备触发下载...`);
            aiVideoJobProgress.set(jobId, {
              completed: completedLoops + 0.88,
              total: totalLoops,
              status: 'running',
              message: `⬇️ 视频已生成，正在打开下载菜单...`
            });

            // 7.1 先将鼠标移动到视频卡片上悬停，唤出悬浮工具栏 (flow-video-hotbar)
            await humanMoveTo(Input, detected.tileRect);
            await new Promise(r => setTimeout(r, randomInt(450, 800)));

            // 重新获取一次 menuBtn 精确坐标并物理点击
            const freshMenuBtnRes = await Runtime.evaluate({
              expression: `(() => {
                const tiles = Array.from(document.querySelectorAll('flow-video-tile'));
                const targetTile = tiles.find(t => {
                  const img = t.querySelector('img.thumbnail');
                  return img && img.getAttribute('src') === ${JSON.stringify(detected.src)};
                }) || tiles[0];
                if (!targetTile) return null;
                const menuBtn = targetTile.querySelector('flow-video-hotbar button.mat-mdc-menu-trigger');
                if (!menuBtn) return null;
                const r = menuBtn.getBoundingClientRect();
                return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: Math.max(16, r.width), height: Math.max(16, r.height) };
              })()`,
              returnByValue: true
            });

            const menuRect = freshMenuBtnRes.result?.value || detected.menuBtnRect;
            await humanClick(Input, menuRect);
            await new Promise(r => setTimeout(r, randomInt(700, 1100)));

            // 7.2 在弹出的菜单中定位 download (下载 / Download) 菜单项并悬停/点击展开分辨率子菜单
            const dlMenuItemRes = await Runtime.evaluate({
              expression: `(() => {
                const items = Array.from(document.querySelectorAll('.cdk-overlay-container [role="menuitem"]'));
                const dlItem = items.find(el => {
                  const txt = (el.innerText || '').toLowerCase();
                  return txt.includes('download') || txt.includes('下载');
                });
                if (!dlItem) return null;
                const r = dlItem.getBoundingClientRect();
                return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
              })()`,
              returnByValue: true
            });

            if (dlMenuItemRes.result?.value) {
              const clickTime = Date.now();
              await humanClick(Input, dlMenuItemRes.result.value);
              await new Promise(r => setTimeout(r, randomInt(700, 1100)));

              // 7.3 在子菜单中选择对应分辨率 (720p / 360p / 原始尺寸 / Original)
              const subItemRes = await Runtime.evaluate({
                expression: `(() => {
                  const items = Array.from(document.querySelectorAll('.cdk-overlay-container [role="menuitem"]'));
                  const targetRes = ${JSON.stringify(resolution)};
                  // 优先匹配目标分辨率或“原始尺寸 / Original size”
                  const match = items.find(el => {
                    if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('mat-mdc-menu-item-disabled')) return false;
                    const txt = (el.innerText || '').toLowerCase();
                    return txt.includes(targetRes.toLowerCase()) || txt.includes('原始尺寸') || txt.includes('original');
                  }) || items.find(el => {
                    if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('mat-mdc-menu-item-disabled')) return false;
                    const txt = (el.innerText || '').toLowerCase();
                    return txt.includes('720p') || txt.includes('360p');
                  });

                  if (!match) return null;
                  const r = match.getBoundingClientRect();
                  return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, text: (match.innerText || '').trim() };
                })()`,
                returnByValue: true
              });

              if (subItemRes.result?.value) {
                console.log(`${stepPrefix} 🖱️ 正在点击下载分辨率选项: ${subItemRes.result.value.text.replace(/\n/g, ' ')}`);
                await humanClick(Input, subItemRes.result.value);
              }

              aiVideoJobProgress.set(jobId, {
                completed: completedLoops + 0.93,
                total: totalLoops,
                status: 'running',
                message: `⬇️ 正在下载视频文件并写入视频库...`
              });

              // 7.4 等待视频文件下载落盘并移入 download/videos/{userId}/
              const targetUserId = userId || task.userId || 1;
              const userVideoDir = path.join(videoDownloadDir, String(targetUserId));
              const userThumbDir = path.join(videoThumbDir, String(targetUserId));

              const movedVideos = await waitForAndMoveVideoDownload(clickTime, sysDir, userVideoDir, 90, checkCancel);
              if (movedVideos.length > 0) {
                for (const vidFile of movedVideos) {
                  const fullVideoPath = path.join(userVideoDir, vidFile);
                  const thumbFile = vidFile.replace(/\.[^/.]+$/, '.jpg');
                  const fullThumbPath = path.join(userThumbDir, thumbFile);

                  await generateVideoThumbnail(fullVideoPath, fullThumbPath);

                  const relativePath = `${targetUserId}/${vidFile}`.replace(/\\/g, '/');
                  task.downloadedFiles.push(relativePath);

                  // 实时登记到 assets 表 (type = 'video')，使其立即进入本地视频库
                  try {
                    db.prepare('INSERT OR IGNORE INTO assets (user_id, job_id, type, file_path) VALUES (?, ?, ?, ?)').run(
                      targetUserId,
                      jobId,
                      'video',
                      relativePath
                    );
                  } catch (dbErr: any) {
                    console.warn(`${stepPrefix} 写入 assets 表警告: ${dbErr.message}`);
                  }
                }

                // 将该新视频的缩略图加入已处理快照，防止下一轮循环重复识别
                beforeSrcs.push(detected.src);
                task.status = 'completed';
                newVideoDownloaded = true;
                break;
              } else {
                console.warn(`${stepPrefix} ⚠️ 触发下载后未在下载目录检测到新视频，继续尝试...`);
                await closeOverlayIfPresent(Runtime, Input);
              }
            } else {
              await closeOverlayIfPresent(Runtime, Input);
            }
          }
        }

        if (!newVideoDownloaded) {
          console.error(`${stepPrefix} ❌ AI 视频生成超时或下载失败`);
          task.status = 'failed';
        }

        completedLoops++;
        aiVideoJobProgress.set(jobId, {
          completed: completedLoops,
          total: totalLoops,
          status: completedLoops >= totalLoops ? 'completed' : 'running',
          message: `✅ 已完成 ${completedLoops}/${totalLoops} 个视频生成`
        });

        // 多任务/多循环之间的随机冷却休息 (8 ~ 18 秒)，规避高频自动化风控
        const hasMoreLoops = i < loopCount - 1 || tIdx < tasks.length - 1;
        if (hasMoreLoops) {
          const cooldownMs = randomInt(8000, 18000);
          console.log(`${stepPrefix} 🛡️ 账号防风控冷却休息 ${Math.round(cooldownMs / 1000)} 秒...`);
          aiVideoJobProgress.set(jobId, {
            completed: completedLoops,
            total: totalLoops,
            status: 'running',
            message: `🛡️ 账号安全冷却休息中 (${Math.round(cooldownMs / 1000)}秒)...`
          });
          await new Promise(r => setTimeout(r, cooldownMs));
        }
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
        message: `❌ 异常: ${msg.slice(0, 50)}`
      });
    }
    tasks.forEach((t: any) => {
      if (t.status !== 'completed') t.status = 'failed';
    });
  } finally {
    cancelledAiVideoJobs.delete(jobId);
    // 仅断开 CDP 客户端连接，保留 Archive 标签页不关闭，避免下次任务重新打开标签页触发 reCAPTCHA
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
        console.log(`\n🎬 [FlowAI] 开始处理 AI 视频任务文件: ${filename}`);

        const taskData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

        try {
          db.prepare('UPDATE tasks SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run('running', jobId);
        } catch (e) {}

        const updatedTaskData = await executeAiVideoBatch(taskData, jobId, taskData.userId);

        if (updatedTaskData && fs.existsSync(filePath)) {
          try {
            fs.writeFileSync(filePath, JSON.stringify(updatedTaskData, null, 2));
          } catch (e) {}
        }

        let finalStatus = 'completed';
        const resultFiles: string[] = [];
        if (updatedTaskData) {
          const list = Array.isArray(updatedTaskData) ? updatedTaskData : (updatedTaskData.tasks || []);
          if (list.some((t: any) => t.status === 'failed')) {
            finalStatus = resultFiles.length > 0 ? 'completed' : 'failed';
          }
          list.forEach((t: any) => {
            if (t.downloadedFiles && Array.isArray(t.downloadedFiles)) {
              resultFiles.push(...t.downloadedFiles);
            }
          });
          if (resultFiles.length === 0 && list.some((t: any) => t.status === 'failed')) {
            finalStatus = 'failed';
          }
        }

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

          db.prepare(
            'UPDATE tasks SET status = ?, progress = 100, data = ?, result_files = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
          ).run(statusToSave, JSON.stringify(updatedTaskData || taskData), JSON.stringify(resultFiles), jobId);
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
