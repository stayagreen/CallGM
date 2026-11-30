import io from "socket.io-client";
import fs from "fs";
import path from "path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { pathToFileURL } from "url";
import CDP from "chrome-remote-interface";
import { jobProgress, executeBatch, cancelledJobs, downloadDir, ensureBrowserLaunched, FLOW_CHROME_PORT } from "../automation.js";
import { aiVideoJobProgress, cancelledAiVideoJobs, captureFlowScreenshot, DEFAULT_FLOW_CONCURRENCY, drainAndRestartFlowBrowser, ensureFlowWindowVisible, executeAiVideoBatch, MAX_FLOW_CONCURRENCY, normalizeFlowConcurrency, probeFlowAccountHealth, videoDownloadDir } from "../ai_video_automation.js";
import { classifyFlowError, DEFAULT_AI_VIDEO_SELF_HEAL_CONFIG, normalizeSelfHealConfig, sanitizePoolGroup, type AiVideoSelfHealConfig, type FlowExecutionStage } from "../src/lib/flowPoolErrorClassifier.js";

// ========= 本地配置与设备标识 =========
const configPath = path.join(process.cwd(), "config.json");
const HANDSHAKE_PORT = Number(process.env.LOCAL_HANDSHAKE_PORT) || 41234;

const WORKER_VERSION_FILES = [
    "worker.ts",
    "ai_video_automation.ts",
    "automation.ts",
    "src/lib/flowVideoDownload.ts",
    "src/lib/flowPoolErrorClassifier.ts",
    "video_automation.ts",
    "watermarkRemover.ts",
    "xhs_automation.ts"
] as const;

function computeLocalWorkerVersion(rootDir = process.cwd()): string {
    const hash = crypto.createHash("sha256");
    let found = 0;
    for (const rel of WORKER_VERSION_FILES) {
        const full = path.join(rootDir, ...rel.split("/"));
        if (fs.existsSync(full)) {
            const normalized = fs.readFileSync(full, "utf-8").replace(/\r\n/g, "\n");
            hash.update(rel);
            hash.update("\0");
            hash.update(normalized);
            hash.update("\0");
            found++;
        }
    }
    return found > 0 ? hash.digest("hex").slice(0, 16) : "unknown";
}

const LOCAL_WORKER_VERSION = computeLocalWorkerVersion();

interface WorkerLocalConfig {
    SERVER_URL?: string;
    WORKER_TOKEN?: string;
    MACHINE_ID?: string;
    WORKER_MODE?: "pool" | "personal";
    POOL_GROUP?: string;
    FLOW_CONCURRENCY?: number;
}

function readLocalConfig(): WorkerLocalConfig {
    if (!fs.existsSync(configPath)) return {};
    try {
        let configContent = fs.readFileSync(configPath, "utf-8");
        if (configContent.charCodeAt(0) === 0xFEFF) {
            configContent = configContent.slice(1);
        }
        if (configContent.includes("\u0000")) {
            configContent = fs.readFileSync(configPath, "utf16le");
            if (configContent.charCodeAt(0) === 0xFEFF) {
                configContent = configContent.slice(1);
            }
        }
        return JSON.parse(configContent.trim()) || {};
    } catch (e) {
        console.warn("[配置] 读取 config.json 失败:", e);
        return {};
    }
}

function saveLocalConfig(next: WorkerLocalConfig) {
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2), "utf-8");
}

const initialConfig = readLocalConfig();
let MACHINE_ID =
    typeof initialConfig.MACHINE_ID === "string" && /^[a-zA-Z0-9_-]{6,128}$/.test(initialConfig.MACHINE_ID)
        ? initialConfig.MACHINE_ID
        : crypto.randomUUID();

if (initialConfig.MACHINE_ID !== MACHINE_ID) {
    saveLocalConfig({ ...initialConfig, MACHINE_ID });
}

let currentServerUrl =
    typeof initialConfig.SERVER_URL === "string" && initialConfig.SERVER_URL.trim()
        ? initialConfig.SERVER_URL.trim().replace(/\/+$/, "")
        : (typeof process.env.CALLGM_SERVER_URL === "string" && process.env.CALLGM_SERVER_URL.trim()
            ? process.env.CALLGM_SERVER_URL.trim().replace(/\/+$/, "")
            : "");
let currentWorkerToken =
    typeof initialConfig.WORKER_TOKEN === "string" &&
    initialConfig.WORKER_TOKEN.trim() &&
    initialConfig.WORKER_TOKEN.trim() !== "wk-YOUR_TOKEN_HERE"
        ? initialConfig.WORKER_TOKEN.trim()
        : "";

let currentWorkerMode: "pool" | "personal" =
    initialConfig.WORKER_MODE === "personal"
        ? "personal"
        : initialConfig.WORKER_MODE === "pool"
            ? "pool"
            : (currentServerUrl && currentWorkerToken ? "pool" : "personal");
let currentPoolGroup = sanitizePoolGroup(initialConfig.POOL_GROUP);

let socket: ReturnType<typeof io> | null = null;
let registeredWorkerId: string | null = null;
let registeredWorkerName: string | null = null;
const activeFlowJobIds = new Set<string>();
const cancelledFlowJobIds = new Set<string>();
let maxFlowConcurrency = normalizeFlowConcurrency(initialConfig.FLOW_CONCURRENCY ?? DEFAULT_FLOW_CONCURRENCY);
let pendingConnectWaiters: Array<(connected: boolean) => void> = [];
let isProbingHealth = false;
let isRecoveringBrowser = false;
let isUpdatingSelf = false;
let lastFailedUpdateVersion = "";
let lastFailedUpdateAt = 0;
let completedVideosSinceRestart = 0;
let selfHealConfig: AiVideoSelfHealConfig = { ...DEFAULT_AI_VIDEO_SELF_HEAL_CONFIG };

const OTA_PROTECTED_PREFIXES = ["config.json", "data/", "logs/", "runtime/", "node_modules/", "downloads/"];

function resolveSafeOtaTargetPath(rootDir: string, relPath: string): string | null {
    if (typeof relPath !== "string" || !relPath.trim() || relPath.includes("\0")) return null;
    const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized || normalized.startsWith("..") || normalized.includes("/../") || normalized.endsWith("/..")) {
        return null;
    }
    const lower = normalized.toLowerCase();
    if (OTA_PROTECTED_PREFIXES.some((prefix) => lower === prefix.replace(/\/$/, "") || lower.startsWith(prefix))) {
        return null;
    }
    const absRoot = path.resolve(rootDir);
    const absTarget = path.resolve(absRoot, ...normalized.split("/"));
    if (absTarget !== absRoot && !absTarget.startsWith(absRoot + path.sep)) {
        return null;
    }
    return absTarget;
}

function runNpmInstallInCwd(cwd: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const isWin = process.platform === "win32";
        const bin = isWin ? "cmd.exe" : "npm";
        const args = isWin
            ? ["/d", "/c", "npm", "install", "--registry=https://registry.npmmirror.com", "--no-audit", "--no-fund"]
            : ["install", "--registry=https://registry.npmmirror.com", "--no-audit", "--no-fund"];
        execFile(
            bin,
            args,
            {
                cwd,
                env: {
                    ...process.env,
                    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: "true",
                    PUPPETEER_SKIP_DOWNLOAD: "true"
                },
                timeout: 180_000,
                windowsHide: true
            },
            (err, _stdout, stderr) => {
                if (err) {
                    reject(new Error(stderr?.trim() || err.message));
                    return;
                }
                resolve();
            }
        );
    });
}

async function performSafeSelfUpdate(targetVersion: string, reason = "服务端下发节点热更新指令") {
    const cleanTarget = String(targetVersion || "").trim();
    if (!cleanTarget || cleanTarget === LOCAL_WORKER_VERSION) {
        return;
    }
    if (isUpdatingSelf) {
        console.log("[OTA自更新] 已在执行自动更新，忽略重复指令。");
        return;
    }
    if (lastFailedUpdateVersion === cleanTarget && Date.now() - lastFailedUpdateAt < 5 * 60 * 1000) {
        console.warn(`[OTA自更新] 版本 ${cleanTarget} 刚失败过，等待冷却后再重试。`);
        return;
    }
    if (!currentServerUrl || !currentWorkerToken) {
        return;
    }

    isUpdatingSelf = true;
    const safeReason = String(reason || "自动更新节点程序").slice(0, 200);
    console.log(`\n⬆️ [OTA自更新] 收到热更新指令 (${LOCAL_WORKER_VERSION} -> ${cleanTarget}): ${safeReason}`);

    if (socket && socket.connected) {
        socket.emit("worker:self_update_status", {
            state: "updating",
            targetVersion: cleanTarget,
            message: `正在等待当前任务完成并热更新至 ${cleanTarget}...`
        });
    }

    try {
        // 排空保护：等当前所有进行中的任务全部完成再更新，避免中断生图/视频任务
        const waitStart = Date.now();
        while ((activeFlowJobIds.size > 0 || jobProgress.size > 0 || isRecoveringBrowser) && Date.now() - waitStart < 10 * 60 * 1000) {
            console.log(`[OTA自更新] 等待本机剩余 ${activeFlowJobIds.size + jobProgress.size} 个任务结束...`);
            await new Promise((r) => setTimeout(r, 2000));
        }
        if (activeFlowJobIds.size > 0 || jobProgress.size > 0) {
            throw new Error("等待当前任务排空超时，已延后本次自动更新");
        }

        const resp = await fetch(`${currentServerUrl.replace(/\/+$/, "")}/api/worker/ota-bundle`, {
            headers: { Authorization: `Bearer ${currentWorkerToken}` },
            signal: AbortSignal.timeout(30_000)
        });
        if (!resp.ok) {
            throw new Error(`拉取更新包失败 (HTTP ${resp.status})`);
        }
        const bundle = (await resp.json()) as {
            version?: string;
            files?: Array<{ path: string; contentBase64: string; sha256: string }>;
        };
        if (!bundle || typeof bundle.version !== "string" || !Array.isArray(bundle.files) || bundle.files.length === 0) {
            throw new Error("服务端返回了无效的更新包格式");
        }

        const installRoot = process.cwd();
        const staged: Array<{ rel: string; targetPath: string; buf: Buffer }> = [];
        for (const item of bundle.files) {
            const targetPath = resolveSafeOtaTargetPath(installRoot, item?.path);
            if (!targetPath) {
                throw new Error(`更新包包含非法路径: ${String(item?.path || "")}`);
            }
            const buf = Buffer.from(String(item.contentBase64 || ""), "base64");
            const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
            if (actualSha !== item.sha256) {
                throw new Error(`文件校验失败: ${item.path}`);
            }
            staged.push({ rel: item.path, targetPath, buf });
        }

        // 检查 package.json 的 dependencies 是否有变化，仅在有变化时才执行 npm install
        let depsChanged = false;
        const pkgEntry = staged.find((s) => s.rel === "package.json");
        if (pkgEntry) {
            try {
                const nextPkg = JSON.parse(pkgEntry.buf.toString("utf-8"));
                const curPkgPath = path.join(installRoot, "package.json");
                const curPkg = fs.existsSync(curPkgPath)
                    ? JSON.parse(fs.readFileSync(curPkgPath, "utf-8"))
                    : {};
                depsChanged = JSON.stringify(nextPkg?.dependencies || {}) !== JSON.stringify(curPkg?.dependencies || {});
            } catch {}
        }

        // 原子写入所有更新文件（不触碰 config.json / data / logs / runtime / node_modules）
        for (const entry of staged) {
            fs.mkdirSync(path.dirname(entry.targetPath), { recursive: true });
            const tmpPath = `${entry.targetPath}.ota_tmp`;
            fs.writeFileSync(tmpPath, entry.buf);
            fs.renameSync(tmpPath, entry.targetPath);
        }

        try {
            fs.writeFileSync(path.join(installRoot, ".worker_version"), bundle.version, "utf-8");
        } catch {}

        if (depsChanged) {
            console.log("[OTA自更新] 检测到依赖项更新，正在自动安装依赖...");
            await runNpmInstallInCwd(installRoot);
        }

        console.log(`✅ [OTA自更新] 已完成热更新 (${LOCAL_WORKER_VERSION} -> ${bundle.version})，3 秒后由守护进程自动拉起新版本！`);
        try { socket?.disconnect(); } catch {}
        try { handshakeServer.close(); } catch {}
        setTimeout(() => process.exit(0), 400);
    } catch (err: any) {
        const errMsg = err?.message || String(err);
        lastFailedUpdateVersion = cleanTarget;
        lastFailedUpdateAt = Date.now();
        console.error("❌ [OTA自更新] 自动热更新失败，将继续保持当前版本运行:", errMsg);
        if (socket && socket.connected) {
            socket.emit("worker:self_update_status", {
                state: "failed",
                targetVersion: cleanTarget,
                error: errMsg
            });
        }
        isUpdatingSelf = false;
    }
}

async function performSafeBrowserRecovery(
    reason: string,
    triggeredBy: "server" | "idle_hygiene" | "manual" = "server"
) {
    if (isRecoveringBrowser) {
        console.log("[FlowAI-自愈] 已在执行受控浏览器重启自愈，忽略重复触发。");
        return;
    }
    isRecoveringBrowser = true;
    const safeReason = String(reason || "节点异常触发受控浏览器安全重启").slice(0, 240);
    console.log(`\n🔄 [FlowAI-自愈] 进入安全重启自愈状态 (${triggeredBy}): ${safeReason}`);

    if (socket && socket.connected) {
        socket.emit("worker:recovery_state", { state: "recovering", reason: safeReason });
    }

    try {
        // 排空保护：等待当前正在运行的并发任务全部结束后再重启受控 Chrome
        const waitStart = Date.now();
        while (activeFlowJobIds.size > 0 && Date.now() - waitStart < 10 * 60 * 1000) {
            console.log(`[FlowAI-自愈] 等待本机剩余 ${activeFlowJobIds.size} 个并发任务完成...`);
            await new Promise((r) => setTimeout(r, 2000));
        }

        const restartRes = await drainAndRestartFlowBrowser(FLOW_CHROME_PORT, safeReason);
        if (!restartRes.ok) {
            if (socket && socket.connected) {
                socket.emit("worker:recovery_complete", {
                    ok: false,
                    reason: safeReason,
                    triggeredBy,
                    error: restartRes.error || "受控浏览器重启失败"
                });
            }
            return;
        }

        completedVideosSinceRestart = 0;
        await openFlowBrowserTabs().catch(() => {});
        await new Promise((r) => setTimeout(r, 4500));
        const probe = await probeFlowAccountHealth({
            allowLaunch: false,
            allowMenuPeek: activeFlowJobIds.size === 0
        });

        if (socket && socket.connected) {
            socket.emit("worker:recovery_complete", {
                ok: true,
                reason: safeReason,
                triggeredBy,
                probe: {
                    browserConnected: probe.browserConnected,
                    workspaceReady: probe.workspaceReady,
                    needsAuth: probe.needsAuth,
                    authReason: probe.authReason,
                    googleEmail: probe.googleEmail,
                    credits: probe.credits,
                    creditConfidence: probe.creditConfidence,
                    creditSource: probe.creditSource,
                    currentUrl: probe.currentUrl
                }
            });
        }
        console.log("✅ [FlowAI-自愈] 受控浏览器安全重启并体检完成，已自动恢复在线接单。");
    } catch (err: any) {
        const errMsg = err?.message || String(err);
        console.error("❌ [FlowAI-自愈] 重启过程发生异常:", errMsg);
        if (socket && socket.connected) {
            socket.emit("worker:recovery_complete", {
                ok: false,
                reason: safeReason,
                triggeredBy,
                error: errMsg
            });
        }
    } finally {
        isRecoveringBrowser = false;
    }
}

let lastHighConfidenceCredits: number | null = null;
let lastMenuPeekAt = 0;
let startupOpenFlowPromise: Promise<any> | null = null;
let startupProbeRunId = 0;

async function reportHealthToServer(allowLaunch = false, allowMenuPeek = false, bringToFront = false) {
    if (!socket || !socket.connected || !registeredWorkerId || isRecoveringBrowser) return null;
    if (isProbingHealth) {
        if (allowLaunch || bringToFront) {
            const waitUntil = Date.now() + 8000;
            while (isProbingHealth && Date.now() < waitUntil) {
                await new Promise((r) => setTimeout(r, 250));
            }
        }
        if (isProbingHealth) return null;
    }
    isProbingHealth = true;
    try {
        const effectiveMenuPeek = allowMenuPeek && activeFlowJobIds.size === 0;
        if (effectiveMenuPeek) {
            lastMenuPeekAt = Date.now();
        }
        const probe = await probeFlowAccountHealth({
            allowLaunch,
            allowMenuPeek: effectiveMenuPeek,
            bringToFront: bringToFront && activeFlowJobIds.size === 0
        });
        if (probe.creditConfidence === "high" && typeof probe.credits === "number") {
            lastHighConfidenceCredits = probe.credits;
        }
        const summaries: string[] = [];
        for (const jobId of activeFlowJobIds) {
            const p = aiVideoJobProgress.get(jobId);
            if (p) {
                summaries.push(`${p.completed}/${p.total}${p.message ? ` ${p.message.slice(0, 40)}` : ""}`);
            }
        }
        if (socket && socket.connected) {
            socket.emit("worker:health_report", {
                browserConnected: probe.browserConnected,
                workspaceReady: probe.workspaceReady,
                needsAuth: probe.needsAuth,
                authReason: probe.authReason,
                googleEmail: probe.googleEmail,
                credits: probe.credits,
                creditConfidence: probe.creditConfidence,
                creditSource: probe.creditSource,
                currentUrl: probe.currentUrl,
                activeSlots: activeFlowJobIds.size,
                maxConcurrency: maxFlowConcurrency,
                activeSummary: summaries.join(" | ").slice(0, 240),
                probedAt: probe.probedAt
            });
        }
        return probe;
    } catch (err: any) {
        console.warn("[号池探针] 健康检测异常:", err?.message || err);
        return null;
    } finally {
        isProbingHealth = false;
    }
}

async function runStartupHealthProbeSequence() {
    const runId = ++startupProbeRunId;
    try {
        if (startupOpenFlowPromise) {
            await Promise.race([
                startupOpenFlowPromise.catch(() => {}),
                new Promise((r) => setTimeout(r, 15_000))
            ]);
        }
        const retryDelays = [3500, 15_000, 20_000];
        for (let i = 0; i < retryDelays.length; i++) {
            await new Promise((r) => setTimeout(r, retryDelays[i]));
            if (runId !== startupProbeRunId || !socket || !socket.connected) return;
            if (activeFlowJobIds.size > 0 || isRecoveringBrowser) return;

            const allowLaunch = currentWorkerMode === "pool";
            const probe = await reportHealthToServer(allowLaunch, true, false);
            if (!probe) continue;
            if (probe.needsAuth) return;
            if (probe.creditConfidence === "high" && typeof probe.credits === "number") {
                return;
            }
            console.log(`[号池探针] 开机自检第 ${i + 1}/${retryDelays.length} 次尚未拿到高可信余额，稍后自动补检...`);
        }
    } catch {}
}

function resolvePendingWaiters(connected: boolean) {
    const waiters = pendingConnectWaiters;
    pendingConnectWaiters = [];
    for (const resolve of waiters) {
        try {
            resolve(connected);
        } catch {}
    }
}

console.log(`启动 CallGM 本地客户端 (设备ID: ${MACHINE_ID}, 版本: ${LOCAL_WORKER_VERSION})...`);

async function postFlowResult(endpoint: string, makeRequest: () => RequestInit & { duplex?: "half" }, jobId?: string) {
    for (let attempt = 1; ; attempt++) {
        const request = makeRequest();
        try {
            const response = await fetch(`${currentServerUrl.replace(/\/+$/, "")}${endpoint}`, request);
            if (response.status < 500) return response;
            await response.body?.cancel();
            throw new Error(`HTTP ${response.status}`);
        } catch (error) {
            if (attempt === 3 || (jobId ? cancelledFlowJobIds.has(jobId) : false)) throw error;
            await new Promise(resolve => setTimeout(resolve, attempt * 2000));
        } finally {
            if (request.body instanceof fs.ReadStream) request.body.destroy();
        }
    }
}

async function downloadMedia(serverUrl: string, relativePath: string): Promise<string> {
    if (!relativePath) return "";
    try {
        const fileName = path.basename(relativePath);
        const localPath = path.join(process.cwd(), "downloads", fileName);
        if (!fs.existsSync(path.dirname(localPath))) {
            fs.mkdirSync(path.dirname(localPath), { recursive: true });
        }

        console.log(`[媒体下载] 正在下载: ${relativePath} -> ${localPath}`);
        const res = await fetch(`${serverUrl.replace(/\/+$/, "")}/api/worker/media?path=${encodeURIComponent(relativePath)}`, {
            headers: currentWorkerToken ? { Authorization: `Bearer ${currentWorkerToken}` } : undefined
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const buffer = await res.arrayBuffer();
        fs.writeFileSync(localPath, Buffer.from(buffer));
        console.log(`[媒体下载] ✅ 下载成功: ${fileName}`);
        return localPath;
    } catch (e: any) {
        console.error(`[媒体下载] ❌ 失败 ${relativePath}:`, e.message);
        return "";
    }
}

function connectToServer(serverUrl: string, workerToken: string): Promise<boolean> {
    const normalizedUrl = serverUrl.trim().replace(/\/+$/, "");
    const normalizedToken = workerToken.trim();

    if (
        socket &&
        socket.connected &&
        currentServerUrl === normalizedUrl &&
        currentWorkerToken === normalizedToken &&
        registeredWorkerId
    ) {
        return Promise.resolve(true);
    }

    currentServerUrl = normalizedUrl;
    currentWorkerToken = normalizedToken;
    saveLocalConfig({
        SERVER_URL: currentServerUrl,
        WORKER_TOKEN: currentWorkerToken,
        MACHINE_ID,
        WORKER_MODE: currentWorkerMode,
        POOL_GROUP: currentPoolGroup,
        FLOW_CONCURRENCY: maxFlowConcurrency
    });

    if (socket) {
        try {
            socket.removeAllListeners();
            socket.disconnect();
        } catch {}
        socket = null;
    }
    registeredWorkerId = null;
    registeredWorkerName = null;

    console.log(`[连接] 正在自动连接主服务器: ${currentServerUrl}`);
    const nextSocket = io(currentServerUrl, {
        reconnection: true,
        reconnectionAttempts: Infinity
    });
    socket = nextSocket;

    const connectPromise = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(Boolean(nextSocket.connected && registeredWorkerId)), 5000);
        pendingConnectWaiters.push((ok) => {
            clearTimeout(timer);
            resolve(ok);
        });
    });

    nextSocket.on("connect", () => {
        console.log("成功连接到主服务器! 等待鉴权...");
        const currentActiveIds = [...activeFlowJobIds];
        nextSocket.emit("register", {
            token: currentWorkerToken,
            flowVideo: true,
            flowConcurrency: MAX_FLOW_CONCURRENCY,
            workerMode: currentWorkerMode,
            poolGroup: currentPoolGroup,
            hostname: os.hostname(),
            workerVersion: LOCAL_WORKER_VERSION,
            activeFlowJobId: currentActiveIds[0] || null,
            activeFlowJobIds: currentActiveIds
        });
    });

    nextSocket.on("auth_error", (msg: string) => {
        console.error(`[鉴权失败] ${msg}`);
        registeredWorkerId = null;
        registeredWorkerName = null;
        resolvePendingWaiters(false);
    });

    nextSocket.on("registered", async (info: any) => {
        registeredWorkerId = info?.workerId || null;
        registeredWorkerName = info?.name || os.hostname();
        if (typeof info?.flowConcurrency === "number") {
            maxFlowConcurrency = normalizeFlowConcurrency(info.flowConcurrency);
        }
        if (info?.selfHealConfig && typeof info.selfHealConfig === "object") {
            selfHealConfig = normalizeSelfHealConfig(info.selfHealConfig);
        }
        console.log(`鉴权成功! 本机节点已上线: ${registeredWorkerName} (${registeredWorkerId}), 并发上限=${maxFlowConcurrency}`);

        // 仅保存节点专属本地参数（如 Chrome 路径），不拉取/覆盖任何脚本文件
        if (info && info.workerConfig) {
            try {
                const parsedConfig = typeof info.workerConfig === "string" ? JSON.parse(info.workerConfig) : info.workerConfig;
                if (parsedConfig && Object.keys(parsedConfig).length > 0) {
                    const dataDir = path.join(process.cwd(), "data");
                    if (!fs.existsSync(dataDir)) {
                        fs.mkdirSync(dataDir, { recursive: true });
                    }
                    const localConfigPath = path.join(dataDir, "config.json");
                    let currentLocalConfig = {};
                    if (fs.existsSync(localConfigPath)) {
                        try {
                            const rawLocal = fs.readFileSync(localConfigPath, "utf-8").replace(/^\uFEFF/, "");
                            currentLocalConfig = JSON.parse(rawLocal || "{}");
                        } catch {}
                    }
                    const mergedConfig = { ...currentLocalConfig, ...parsedConfig };
                    fs.writeFileSync(localConfigPath, JSON.stringify(mergedConfig, null, 2), "utf-8");
                }
            } catch (err: any) {
                console.error("[配置] 写入本地参数失败:", err.message);
            }
        }

        resolvePendingWaiters(true);
        // 节点上线/重启后等待启动拉起浏览器与 Flow 页面渲染稳定，若首次未读到高可信余额会自动快速补检（15s / 35s）
        void runStartupHealthProbeSequence();
    });

    nextSocket.on("worker:probe_now", (payload?: { allowLaunch?: boolean; allowMenuPeek?: boolean; bringToFront?: boolean }) => {
        void reportHealthToServer(
            Boolean(payload?.allowLaunch),
            payload?.allowMenuPeek !== false,
            Boolean(payload?.bringToFront)
        );
    });

    nextSocket.on("worker:open_flow", () => {
        void openFlowBrowserTabs();
    });

    nextSocket.on("worker:self_heal_config", (payload?: any) => {
        if (payload && typeof payload === "object") {
            selfHealConfig = normalizeSelfHealConfig(payload);
            console.log(
                `[FlowAI-自愈] 已同步策略: 最大自动重试=${selfHealConfig.aiVideoMaxAutoRetries}次, 自动重启=${selfHealConfig.aiVideoAutoRestartBrowser}, 空闲重启阈值=${selfHealConfig.aiVideoIdleRestartThreshold}`
            );
        }
    });

    nextSocket.on("worker:recover_browser", (payload?: { reason?: string; triggeredBy?: "server" | "manual" }) => {
        void performSafeBrowserRecovery(
            payload?.reason || "服务端下发安全重启受控浏览器指令",
            payload?.triggeredBy === "manual" ? "manual" : "server"
        );
    });

    nextSocket.on("worker:self_update", (payload?: { version?: string; reason?: string }) => {
        if (payload?.version) {
            void performSafeSelfUpdate(payload.version, payload.reason || "服务端检测到新版本并推送热更新");
        }
    });

    nextSocket.on("worker:capture_screenshot", async (payload?: { requestId?: string }) => {
        const requestId = typeof payload?.requestId === "string" ? payload.requestId : "";
        if (!requestId) return;
        const shot = await captureFlowScreenshot();
        if (nextSocket.connected) {
            nextSocket.emit("worker:screenshot_result", {
                requestId,
                ...shot
            });
        }
    });

    nextSocket.on("worker:update_settings", (payload?: { flowConcurrency?: number; poolGroup?: string; workerMode?: "pool" | "personal" }) => {
        if (typeof payload?.flowConcurrency === "number") {
            maxFlowConcurrency = normalizeFlowConcurrency(payload.flowConcurrency);
        }
        if (typeof payload?.poolGroup === "string") {
            currentPoolGroup = sanitizePoolGroup(payload.poolGroup);
        }
        if (payload?.workerMode === "pool" || payload?.workerMode === "personal") {
            currentWorkerMode = payload.workerMode;
        }
        saveLocalConfig({
            SERVER_URL: currentServerUrl,
            WORKER_TOKEN: currentWorkerToken,
            MACHINE_ID,
            WORKER_MODE: currentWorkerMode,
            POOL_GROUP: currentPoolGroup,
            FLOW_CONCURRENCY: maxFlowConcurrency
        });
        console.log(`[号池] 已同步服务端节点设置: mode=${currentWorkerMode}, group=${currentPoolGroup}, concurrency=${maxFlowConcurrency}`);
    });

    nextSocket.on("run_task", async (taskData: any) => {
        const { id: jobId, data, serverUrl: payloadServerUrl, userId } = taskData;
        const finalServerUrl = (payloadServerUrl || currentServerUrl).replace(/\/+$/, "");

        console.log(`[任务] 收到新任务: ${jobId}, Server: ${finalServerUrl}, User: ${userId}`);

        try {
            if (data && typeof data === "object") {
                data.serverUrl = finalServerUrl;
            }

            const updatedTaskData = await executeBatch(data, `${jobId}.json`, userId);

            let filesToUpload: string[] = [];
            let finalStatus = "completed";

            if (updatedTaskData) {
                const tasksList = Array.isArray(updatedTaskData) ? updatedTaskData : (updatedTaskData.tasks || []);
                if (tasksList.some((t: any) => t.status === "failed")) {
                    finalStatus = "failed";
                }
                tasksList.forEach((t: any) => {
                    if (t.downloadedFiles && Array.isArray(t.downloadedFiles)) {
                        filesToUpload.push(...t.downloadedFiles);
                    }
                });
            }

            console.log(`[任务] 执行完成, 状态: ${finalStatus}, 待上传文件: ${filesToUpload.length}`);

            const uploadFile = async (filePath: string) => {
                const absPath = path.isAbsolute(filePath) ? filePath : path.join(downloadDir, filePath);
                if (!fs.existsSync(absPath)) {
                    console.warn(`[传输] 文件不存在: ${absPath}`);
                    return;
                }

                const fileName = path.basename(absPath);
                const fileData = fs.readFileSync(absPath);
                const base64Data = fileData.toString("base64");

                console.log(`[传输] 上传文件: ${fileName}`);

                try {
                    const response = await fetch(`${finalServerUrl}/api/worker/upload-result`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            token: currentWorkerToken,
                            jobId: jobId,
                            filename: fileName,
                            base64Data: base64Data
                        })
                    });
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    console.log(`[传输] 文件上传成功: ${fileName}`);
                } catch (err) {
                    console.error(`[传输] 上传失败: ${fileName}`, err);
                }
            };

            for (const f of filesToUpload) {
                await uploadFile(f);
            }

            nextSocket.emit("task_status", {
                jobId,
                progress: {
                    status: finalStatus,
                    progress: 100,
                    taskData: updatedTaskData
                },
                status: finalStatus
            });

            jobProgress.delete(`${jobId}.json`);
            jobProgress.delete(jobId);
        } catch (err: any) {
            console.error(`[任务] 失败: ${jobId}`, err);
            nextSocket.emit("task_status", {
                jobId,
                progress: { status: "error", progress: 0, error: err.message },
                status: "error"
            });
        }
    });

    nextSocket.on("cancel_task", (payload: any) => {
        const jobId = payload.jobId;
        if (activeFlowJobIds.has(jobId)) {
            cancelledFlowJobIds.add(jobId);
            cancelledAiVideoJobs.add(jobId);
            console.log(`[FlowAI] 已加入取消队列: ${jobId}`);
            return;
        }
        cancelledJobs.add(jobId);
        console.log(`[任务] 已加入取消队列: ${jobId}`);
    });

    nextSocket.on("run_ai_video_task", async ({
        id: jobId,
        data,
        userId,
        concurrency,
        selfHealConfig: payloadSelfHeal,
        preferPoolFailover
    }: {
        id: string;
        data: any;
        userId: number;
        concurrency?: number;
        selfHealConfig?: AiVideoSelfHealConfig;
        preferPoolFailover?: boolean;
    }) => {
        const effectiveConcurrency = normalizeFlowConcurrency(concurrency ?? data?.flowConcurrency ?? maxFlowConcurrency);
        maxFlowConcurrency = effectiveConcurrency;
        if (payloadSelfHeal && typeof payloadSelfHeal === "object") {
            selfHealConfig = normalizeSelfHealConfig(payloadSelfHeal);
        }
        if (activeFlowJobIds.has(jobId)) return;
        if (isUpdatingSelf) {
            console.warn(`[FlowAI] 本节点正在自动热更新程序，退回任务 ${jobId} 交由其他节点处理`);
            if (nextSocket.connected) nextSocket.emit("ai_video_rejected", { jobId, reason: "updating" });
            return;
        }
        if (isRecoveringBrowser) {
            console.warn(`[FlowAI] 本节点正在自愈重启浏览器，退回任务 ${jobId} 交由其他节点处理`);
            if (nextSocket.connected) nextSocket.emit("ai_video_rejected", { jobId, reason: "recovering" });
            return;
        }
        if (activeFlowJobIds.size >= effectiveConcurrency) {
            console.warn(`[FlowAI] 当前并发已满 (${activeFlowJobIds.size}/${effectiveConcurrency})，退回任务 ${jobId} 重新排队`);
            if (nextSocket.connected) nextSocket.emit("ai_video_rejected", { jobId, reason: "concurrency_limit" });
            return;
        }
        activeFlowJobIds.add(jobId);
        cancelledFlowJobIds.delete(jobId);
        console.log(`[FlowAI] 收到并发任务 ${jobId} (本机并发 ${activeFlowJobIds.size}/${effectiveConcurrency})`);
        const headers = { Authorization: `Bearer ${currentWorkerToken}` };
        const reports: { downloadedFiles: string[]; status: string }[] = [];
        let message = "";
        let lastErrorStage: FlowExecutionStage | undefined;
        let newlyUploadedCount = 0;
        let downloadDirectory: string | undefined;

        try {
            downloadDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "callgm-flow-"));
            const preserveCompletedSubtasks = data?.preserveCompletedSubtasks === true;
            const rawTaskList = Array.isArray(data) ? data : (data.tasks || []);
            const preExistingFilesByTask: string[][] = rawTaskList.map((task: any) =>
                preserveCompletedSubtasks && Array.isArray(task?.downloadedFiles)
                    ? task.downloadedFiles.filter((f: any) => typeof f === "string" && f.trim().length > 0)
                    : []
            );
            const tasks = rawTaskList.map((task: any, idx: number) => ({
                ...task,
                downloadedFiles: [...preExistingFilesByTask[idx]]
            }));
            const uploadedFiles = new Map<string, string>();
            const totalLoops = Math.max(1, tasks.reduce((sum: number, t: any) => sum + Math.max(1, parseInt(String(t?.count)) || 1), 0));
            const initialProgress = {
                completed: preExistingFilesByTask.reduce((s, arr) => s + arr.length, 0),
                total: totalLoops,
                status: "running",
                message: `🚀 本机已接收任务 (并发槽位 ${activeFlowJobIds.size}/${effectiveConcurrency})，正在进入队列...`
            };
            aiVideoJobProgress.set(jobId, initialProgress);
            if (nextSocket.connected) nextSocket.emit("ai_video_progress", { ...initialProgress, jobId });
            const effectiveSelfHeal = normalizeSelfHealConfig(payloadSelfHeal || data?.selfHealConfig || selfHealConfig);
            const result = await executeAiVideoBatch(
                {
                    tasks,
                    flowConcurrency: effectiveConcurrency,
                    preserveCompletedSubtasks,
                    selfHealConfig: effectiveSelfHeal,
                    preferPoolFailover: Boolean(preferPoolFailover ?? data?.preferPoolFailover)
                },
                jobId,
                userId,
                {
                    serverUrl: currentServerUrl,
                    downloadDirectory,
                    onVideo: async (file, taskIndex, mediaType) => {
                        if (cancelledFlowJobIds.has(jobId)) return;
                        const isImage = mediaType === "image" || /^flow_image_/i.test(path.basename(file)) || /\.(png|jpe?g|webp)$/i.test(file);
                        const progress = aiVideoJobProgress.get(jobId);
                        if (progress) {
                            aiVideoJobProgress.set(jobId, {
                                ...progress,
                                message: isImage ? "正在将电脑上的图片回传服务器…" : "正在将电脑上的视频回传服务器…"
                            });
                        }
                        const filename = path.basename(file);
                        const baseDir = isImage ? downloadDir : videoDownloadDir;
                        const fileDir = path.dirname(file);
                        const safeSubdir = fileDir && fileDir !== "." ? fileDir : String(userId || 1);
                        const localPath = path.join(baseDir, safeSubdir, filename);
                        const taskIndexQuery =
                            typeof taskIndex === "number" && Number.isInteger(taskIndex) && taskIndex >= 0
                                ? `?taskIndex=${encodeURIComponent(String(taskIndex))}`
                                : "";
                        try {
                            const { size } = await fs.promises.stat(localPath);
                            const response = await postFlowResult(
                                `/api/worker/ai-video-result/${encodeURIComponent(jobId)}/${encodeURIComponent(filename)}${taskIndexQuery}`,
                                () => ({
                                    method: "POST",
                                    headers: { ...headers, "Content-Type": "application/octet-stream", "Content-Length": String(size) },
                                    body: fs.createReadStream(localPath) as unknown as BodyInit,
                                    duplex: "half",
                                    signal: AbortSignal.timeout(240_000)
                                }),
                                jobId
                            );
                            if (!response.ok) throw new Error(`HTTP ${response.status}`);
                            const { file: remotePath } = (await response.json()) as { file: string };
                            uploadedFiles.set(file, remotePath);
                            newlyUploadedCount++;
                        } catch (error) {
                            message = isImage
                                ? "有图片未能回传，生成的图片已保存在电脑客户端。"
                                : "有视频未能回传，生成的视频已保存在电脑客户端。";
                            console.error(`[FlowAI] 上传 ${filename} 失败:`, error);
                        }
                    }
                }
            );
            const progress = aiVideoJobProgress.get(jobId);
            if (progress?.status === "failed" && progress.message) {
                message = [progress.message, message].filter(Boolean).join("。");
            }
            if (!Array.isArray(result) && result?.lastErrorStage) {
                lastErrorStage = result.lastErrorStage;
            }
            const resultTasks = Array.isArray(result) ? result : (result?.tasks || []);
            resultTasks.forEach((task: any, idx: number) => {
                const preExistingSet = new Set<string>(preExistingFilesByTask[idx] || []);
                const rawDownloaded: string[] = Array.isArray(task.downloadedFiles) ? task.downloadedFiles : [];
                const downloadedFiles: string[] = Array.from(new Set<string>(
                    rawDownloaded.flatMap((file: string) => {
                        if (uploadedFiles.has(file)) return [uploadedFiles.get(file)!];
                        if (preExistingSet.has(file)) return [file];
                        return [];
                    })
                ));
                const expected = Math.max(1, parseInt(task.count) || 1);
                const isImageTask = task.mediaType === "image";
                const subtaskOk =
                    downloadedFiles.length >= expected ||
                    (isImageTask && task.status === "completed" && downloadedFiles.length >= 1);
                reports.push({ downloadedFiles, status: subtaskOk ? "completed" : "failed" });
            });
            if (!message && reports.some(report => report.status === "failed")) {
                message = "部分 Flow 作品未能生成，请检查电脑上的 Flow 浏览器。";
            }
        } catch (error) {
            message = error instanceof Error ? error.message : String(error);
            lastErrorStage = lastErrorStage || "pre_submit";
            console.error(`[FlowAI] 任务 ${jobId} 失败:`, error);
        } finally {
            const errorClassification = message ? classifyFlowError(message) : null;
            try {
                const response = await postFlowResult(
                    `/api/worker/ai-video-finish/${encodeURIComponent(jobId)}`,
                    () => ({
                        method: "POST",
                        headers: { ...headers, "Content-Type": "application/json" },
                        body: JSON.stringify({
                            tasks: reports,
                            message,
                            errorCategory: errorClassification?.category,
                            lastErrorStage
                        }),
                        signal: AbortSignal.timeout(20_000)
                    }),
                    jobId
                );
                if (!response.ok && !cancelledFlowJobIds.has(jobId)) throw new Error(`HTTP ${response.status}`);
            } catch (error) {
                console.error(`[FlowAI] 任务 ${jobId} 回执失败:`, error);
            } finally {
                completedVideosSinceRestart += newlyUploadedCount;
                aiVideoJobProgress.delete(jobId);
                cancelledAiVideoJobs.delete(jobId);
                cancelledFlowJobIds.delete(jobId);
                activeFlowJobIds.delete(jobId);
                if (nextSocket.connected) nextSocket.emit("ai_video_ready", { jobId });
                setTimeout(() => { void reportHealthToServer(false); }, 2500);
                if (downloadDirectory) {
                    await fs.promises.rm(downloadDirectory, { recursive: true, force: true }).catch(console.error);
                }

                // 空闲定期重启受控浏览器释放内存（仅当本机无任何并发任务且达到阈值）
                if (
                    !isRecoveringBrowser &&
                    activeFlowJobIds.size === 0 &&
                    selfHealConfig.aiVideoAutoRestartBrowser &&
                    selfHealConfig.aiVideoIdleRestartThreshold > 0 &&
                    completedVideosSinceRestart >= selfHealConfig.aiVideoIdleRestartThreshold
                ) {
                    const doneCount = completedVideosSinceRestart;
                    setTimeout(() => {
                        if (!isRecoveringBrowser && activeFlowJobIds.size === 0 && completedVideosSinceRestart >= selfHealConfig.aiVideoIdleRestartThreshold) {
                            void performSafeBrowserRecovery(`已累计完成 ${doneCount} 条视频，空闲定期重启释放浏览器内存`, "idle_hygiene");
                        }
                    }, 3000);
                }
            }
        }
    });

    nextSocket.on("admin_command", async (data: any) => {
        if (data && (data.action === "launch_chrome" || data.action === "reset_chrome")) {
            console.log(`[Worker] 收到管理命令 '${data.action}', 正在检测并配置 Chrome CDP 端口 9222...`);
            await ensureBrowserLaunched();
        }
    });

    nextSocket.on("launch_chrome", async () => {
        console.log("[Worker] 收到前端按键请求: 正在初始化并启动 Chrome CDP...");
        await ensureBrowserLaunched();
    });

    nextSocket.on("run_xhs_publish", async (payload: any) => {
        const { noteId, videoPath, coverPath, title, content, tags, is_draft, serverUrl: payloadServerUrl } = payload;
        const finalServerUrl = (payloadServerUrl || currentServerUrl).replace(/\/+$/, "");

        console.log(`\n===================================================`);
        console.log(`[XHS 发布] 收到任务下发, noteId=${noteId}`);
        console.log(`===================================================`);

        let progressTimer: NodeJS.Timeout | null = null;
        try {
            nextSocket.emit("xhs_publish_progress", {
                noteId,
                status: "publishing",
                progress: 12,
                message: "正在拉取发布视频与封面素材..."
            });

            const localVideo = await downloadMedia(finalServerUrl, videoPath);
            const localCover = await downloadMedia(finalServerUrl, coverPath);

            if (!localVideo) {
                throw new Error("下载核心媒体素材失败，请重试或检查服务器连接");
            }

            nextSocket.emit("xhs_publish_progress", {
                noteId,
                status: "publishing",
                progress: 20,
                message: "素材已就绪，正在连接本机浏览器..."
            });

            const dbPath = "./src/db/db.js";
            const dbMockModule = await import(dbPath);
            if (dbMockModule.default && (dbMockModule.default as any).store) {
                (dbMockModule.default as any).store.set(noteId, {
                    id: noteId,
                    user_id: 1,
                    video_path: localVideo,
                    cover_path: localCover,
                    title,
                    content,
                    tags,
                    is_draft: is_draft,
                    publish_status: "publishing"
                });
            }

            let scriptName = "xhs_automation.ts";
            if (!fs.existsSync(path.join(process.cwd(), scriptName))) {
                scriptName = "xhs_automation.js";
            }
            const absolutePath = path.join(process.cwd(), scriptName);
            const fileUrl = pathToFileURL(absolutePath).href;
            const { executeXhsPublish, xhsProgressMap } = await import(fileUrl);

            progressTimer = setInterval(() => {
                const currentProgress = xhsProgressMap.get(noteId);
                if (currentProgress) {
                    nextSocket.emit("xhs_publish_progress", {
                        noteId,
                        status: currentProgress.status,
                        progress: currentProgress.progress,
                        message: currentProgress.message,
                        url: (currentProgress as any).url,
                        errorMessage: (currentProgress as any).error || (currentProgress as any).message
                    });
                }
            }, 1200);

            const result = await executeXhsPublish(noteId);
            clearInterval(progressTimer);

            if (result && result.success) {
                nextSocket.emit("xhs_publish_progress", {
                    noteId,
                    status: "success",
                    progress: 100,
                    message: "小红书笔记发布成功！",
                    url: result.url
                });
            } else {
                throw new Error(result?.error || "发布执行失败，未检测到发布成功状态");
            }
        } catch (err: any) {
            if (progressTimer) clearInterval(progressTimer);
            console.error("[XHS 发布] 操作失败:", err.message);
            nextSocket.emit("xhs_publish_progress", {
                noteId,
                status: "failed",
                progress: 0,
                message: `操作失败: ${err.message}`,
                errorMessage: err.message
            });
        }
    });

    nextSocket.on("disconnect", () => {
        console.log("与服务器断开连接...");
    });

    return connectPromise;
}

// 定期上报心跳和任务进度
setInterval(() => {
    if (!socket || !socket.connected) return;
    socket.emit("heartbeat");
    for (const [jobId, progress] of jobProgress.entries()) {
        socket.emit("task_status", { jobId, progress, status: (progress as any).status || "running" });
    }
    for (const jobId of activeFlowJobIds) {
        const progress = aiVideoJobProgress.get(jobId);
        if (progress) socket.emit("ai_video_progress", { ...progress, jobId });
    }
}, 2000);

// 定期检测 Flow 账号健康与剩余积分（每 90 秒；若空闲且积分未知或偏低，每 4 分钟自动做一次安全头像余额复检自愈）
setInterval(() => {
    if (!socket || !socket.connected || !registeredWorkerId) return;
    const shouldAutoMenuRecheck =
        activeFlowJobIds.size === 0 &&
        (lastHighConfidenceCredits === null || lastHighConfidenceCredits < 20) &&
        Date.now() - lastMenuPeekAt >= 4 * 60 * 1000;
    void reportHealthToServer(false, shouldAutoMenuRecheck);
}, 90_000);

// ========= 内置本机握手服务 (127.0.0.1:41234) =========
// 浏览器登录网页后自动向本机握手并下发连接凭证，实现零配置即登即连
function setLoopbackCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse) {
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/[^/\s]+$/i.test(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
}

function sendJson(res: http.ServerResponse, statusCode: number, body: Record<string, unknown>) {
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
}

let enrollmentState: "idle" | "pending" | "approved" | "rejected" = "idle";
let enrollmentId: string | null = null;
let enrollmentSecret: string | null = null;
let enrollmentMessage = "";
let enrollmentPollTimer: NodeJS.Timeout | null = null;

function stopEnrollmentPolling() {
    if (enrollmentPollTimer) {
        clearInterval(enrollmentPollTimer);
        enrollmentPollTimer = null;
    }
}

async function openFlowBrowserTabs(enrollOrigin?: string): Promise<{ ok: boolean; error?: string }> {
    try {
        const launched = await ensureBrowserLaunched({ flow: true });
        if (!launched) {
            return { ok: false, error: "未能启动受控 Chrome（端口 9223），请确认本机已安装 Google Chrome" };
        }
        await new Promise((r) => setTimeout(r, 1000));
        const targets = await CDP.List({ host: "127.0.0.1", port: FLOW_CHROME_PORT });
        const pages = (targets || []).filter((t: any) => t && t.type === "page");

        let flowTab = pages.find((t: any) => /^https:\/\/(?:flow\.google(?:\.com)?|labs\.google\/(?:[^/?#]+\/)*flow)/i.test(String(t.url || "")));
        if (!flowTab) {
            flowTab = await CDP.New({ host: "127.0.0.1", port: FLOW_CHROME_PORT, url: "https://flow.google.com/" });
        }

        const activeTabId = (enrollOrigin && /^https?:\/\//i.test(enrollOrigin))
            ? (() => {
                const enrollUrl = `${enrollOrigin.replace(/\/+$/, "")}/pool-enroll`;
                const found = pages.find((t: any) => String(t.url || "").includes("/pool-enroll"));
                return found?.id ? { id: found.id, url: null } : { id: null, url: enrollUrl };
            })()
            : null;

        let targetIdToActivate = flowTab?.id || null;
        if (activeTabId) {
            if (activeTabId.id) {
                targetIdToActivate = activeTabId.id;
            } else if (activeTabId.url) {
                const enrollTab = await CDP.New({ host: "127.0.0.1", port: FLOW_CHROME_PORT, url: activeTabId.url });
                targetIdToActivate = enrollTab?.id || targetIdToActivate;
            }
        }
        if (targetIdToActivate) {
            let tmpClient: any = null;
            try {
                tmpClient = await CDP({ host: "127.0.0.1", target: targetIdToActivate, port: FLOW_CHROME_PORT });
                await ensureFlowWindowVisible(tmpClient, targetIdToActivate, { activateTab: true });
            } catch {} finally {
                if (tmpClient) {
                    try { await tmpClient.close(); } catch {}
                }
            }
            await CDP.Activate({ host: "127.0.0.1", port: FLOW_CHROME_PORT, id: targetIdToActivate }).catch(() => {});
        }
        return { ok: true };
    } catch (err: any) {
        return { ok: false, error: err?.message || "拉起 Flow 浏览器失败" };
    }
}

function startEnrollmentPolling(serverOrigin: string, reqId: string, secret: string) {
    stopEnrollmentPolling();
    enrollmentPollTimer = setInterval(async () => {
        try {
            const url = `${serverOrigin.replace(/\/+$/, "")}/api/pool/enroll/status/${encodeURIComponent(reqId)}?secret=${encodeURIComponent(secret)}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
            if (!res.ok) return;
            const data = (await res.json()) as any;
            if (data.status === "approved" && typeof data.workerToken === "string" && data.workerToken.startsWith("wk-")) {
                stopEnrollmentPolling();
                enrollmentState = "approved";
                enrollmentMessage = "管理员已确认，正在自动接入号池...";
                currentWorkerMode = "pool";
                if (typeof data.poolGroup === "string") {
                    currentPoolGroup = sanitizePoolGroup(data.poolGroup);
                }
                if (typeof data.flowConcurrency === "number") {
                    maxFlowConcurrency = normalizeFlowConcurrency(data.flowConcurrency);
                }
                console.log(`[号池入池] ✅ 管理员已确认入池，正在自动连接主服务器...`);
                await connectToServer(serverOrigin, data.workerToken);
            } else if (data.status === "rejected") {
                stopEnrollmentPolling();
                enrollmentState = "rejected";
                enrollmentMessage = "入池申请已被管理员拒绝";
                console.warn("[号池入池] 申请已被管理员拒绝");
            }
        } catch {}
    }, 2500);
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
        let rawBody = "";
        let tooLarge = false;
        req.on("data", (chunk) => {
            rawBody += chunk;
            if (rawBody.length > 64 * 1024) {
                tooLarge = true;
                req.destroy();
                reject(new Error("Payload too large"));
            }
        });
        req.on("end", () => {
            if (tooLarge) return;
            try {
                resolve(JSON.parse(rawBody || "{}"));
            } catch {
                reject(new Error("Invalid JSON"));
            }
        });
        req.on("error", reject);
    });
}

const handshakeServer = http.createServer((req, res) => {
    setLoopbackCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
    }

    const reqUrl = (req.url || "/").split("?")[0];

    if (req.method === "GET" && reqUrl === "/status") {
        sendJson(res, 200, {
            ok: true,
            machineId: MACHINE_ID,
            hostname: os.hostname(),
            connected: Boolean(socket?.connected && registeredWorkerId),
            serverUrl: currentServerUrl,
            workerId: registeredWorkerId,
            workerName: registeredWorkerName
        });
        return;
    }

    if (req.method === "GET" && reqUrl === "/pool-status") {
        void (async () => {
            const probe = await probeFlowAccountHealth({ allowLaunch: false });
            sendJson(res, 200, {
                ok: true,
                machineId: MACHINE_ID,
                hostname: os.hostname(),
                connected: Boolean(socket?.connected && registeredWorkerId),
                serverUrl: currentServerUrl,
                workerId: registeredWorkerId,
                workerName: registeredWorkerName,
                poolGroup: currentPoolGroup,
                flowConcurrency: maxFlowConcurrency,
                enrollmentState,
                enrollmentId,
                enrollmentMessage,
                browserConnected: probe.browserConnected,
                workspaceReady: probe.workspaceReady,
                needsAuth: probe.needsAuth,
                authReason: probe.authReason,
                googleEmail: probe.googleEmail,
                credits: probe.credits,
                currentUrl: probe.currentUrl
            });
        })();
        return;
    }

    if (req.method === "POST" && reqUrl === "/open-flow") {
        void (async () => {
            const result = await openFlowBrowserTabs();
            sendJson(res, result.ok ? 200 : 500, result);
        })();
        return;
    }

    if (req.method === "POST" && reqUrl === "/enroll") {
        void (async () => {
            try {
                const payload = await readJsonBody(req);
                const serverUrl = typeof payload.serverUrl === "string" ? payload.serverUrl.trim() : currentServerUrl;
                const nodeName = typeof payload.nodeName === "string" ? payload.nodeName.trim().slice(0, 64) : os.hostname();

                let parsedUrl: URL;
                try {
                    parsedUrl = new URL(serverUrl);
                } catch {
                    sendJson(res, 400, { ok: false, error: "主服务器地址无效" });
                    return;
                }
                if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
                    sendJson(res, 400, { ok: false, error: "主服务器协议仅支持 http/https" });
                    return;
                }

                const probe = await probeFlowAccountHealth({ allowLaunch: false });
                const resp = await fetch(`${parsedUrl.origin}/api/pool/enroll/request`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        machineId: MACHINE_ID,
                        hostname: os.hostname(),
                        nodeName: nodeName || os.hostname(),
                        googleEmail: probe.googleEmail,
                        credits: probe.credits
                    }),
                    signal: AbortSignal.timeout(10_000)
                });
                const data = (await resp.json()) as any;
                if (!resp.ok || !data.ok || !data.requestId || !data.pollSecret) {
                    sendJson(res, resp.status || 500, { ok: false, error: data?.error || "提交入池申请失败" });
                    return;
                }

                currentServerUrl = parsedUrl.origin;
                currentWorkerMode = "pool";
                enrollmentId = data.requestId;
                enrollmentSecret = data.pollSecret;
                enrollmentState = "pending";
                enrollmentMessage = "已提交申请，等待管理员确认";
                startEnrollmentPolling(parsedUrl.origin, data.requestId, data.pollSecret);

                sendJson(res, 200, {
                    ok: true,
                    enrollmentId: data.requestId,
                    status: "pending"
                });
            } catch (err: any) {
                sendJson(res, 500, { ok: false, error: err?.message || "提交申请异常" });
            }
        })();
        return;
    }

    if (req.method === "POST" && reqUrl === "/reset-enrollment") {
        stopEnrollmentPolling();
        if (socket) {
            try {
                socket.removeAllListeners();
                socket.disconnect();
            } catch {}
            socket = null;
        }
        registeredWorkerId = null;
        registeredWorkerName = null;
        currentWorkerToken = "";
        enrollmentState = "idle";
        enrollmentId = null;
        enrollmentSecret = null;
        enrollmentMessage = "";
        MACHINE_ID = crypto.randomUUID();
        saveLocalConfig({
            SERVER_URL: currentServerUrl,
            WORKER_TOKEN: "",
            MACHINE_ID,
            WORKER_MODE: "pool",
            POOL_GROUP: "default",
            FLOW_CONCURRENCY: maxFlowConcurrency
        });
        sendJson(res, 200, { ok: true, machineId: MACHINE_ID });
        return;
    }

    if (req.method === "POST" && reqUrl === "/connect") {
        void (async () => {
            try {
                const payload = await readJsonBody(req);
                const serverUrl = typeof payload.serverUrl === "string" ? payload.serverUrl.trim() : "";
                const workerToken = typeof payload.workerToken === "string" ? payload.workerToken.trim() : "";

                let parsedUrl: URL;
                try {
                    parsedUrl = new URL(serverUrl);
                } catch {
                    sendJson(res, 400, { ok: false, error: "Invalid serverUrl" });
                    return;
                }
                if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
                    sendJson(res, 400, { ok: false, error: "Unsupported serverUrl protocol" });
                    return;
                }
                if (!workerToken || !workerToken.startsWith("wk-") || workerToken.length > 128) {
                    sendJson(res, 400, { ok: false, error: "Invalid workerToken" });
                    return;
                }

                const connected = await connectToServer(parsedUrl.origin, workerToken);
                sendJson(res, 200, {
                    ok: true,
                    machineId: MACHINE_ID,
                    hostname: os.hostname(),
                    connected,
                    serverUrl: currentServerUrl,
                    workerId: registeredWorkerId,
                    workerName: registeredWorkerName
                });
            } catch (err: any) {
                sendJson(res, 400, { ok: false, error: err?.message || "Invalid request" });
            }
        })();
        return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
});

handshakeServer.on("error", (err: any) => {
    console.warn(`[握手服务] 启动监听 127.0.0.1:${HANDSHAKE_PORT} 失败: ${err.message}`);
});

handshakeServer.listen(HANDSHAKE_PORT, "127.0.0.1", () => {
    console.log(`[握手服务] 已在本机就绪: http://127.0.0.1:${HANDSHAKE_PORT}`);
    const isPoolBootstrap = process.env.CALLGM_POOL_BOOTSTRAP === "1" || currentWorkerMode === "pool";

    if (currentServerUrl && currentWorkerToken) {
        if (isPoolBootstrap) {
            // 虚拟机重启自动拉起 Flow 专用浏览器，并与开机健康自检串联避免时间差扑空
            startupOpenFlowPromise = new Promise((resolve) => {
                setTimeout(() => {
                    void openFlowBrowserTabs().finally(() => resolve(true));
                }, 2000);
            });
        }
        void connectToServer(currentServerUrl, currentWorkerToken);
    } else if (isPoolBootstrap && currentServerUrl) {
        console.log(`[号池向导] 正在自动拉起 Flow 浏览器与一键入池页 (${currentServerUrl}/pool-enroll)...`);
        setTimeout(() => { void openFlowBrowserTabs(currentServerUrl); }, 1500);
    } else {
        console.log("[等待登录] 请在浏览器打开 CallGM 并登录账号，本机客户端将自动连接服务器...");
    }
});
