import io from "socket.io-client";
import fs from "fs";
import path from "path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "url";
import { jobProgress, executeBatch, cancelledJobs, downloadDir, ensureBrowserLaunched } from "../automation.js";
import { aiVideoJobProgress, cancelledAiVideoJobs, DEFAULT_FLOW_CONCURRENCY, executeAiVideoBatch, MAX_FLOW_CONCURRENCY, normalizeFlowConcurrency, videoDownloadDir } from "../ai_video_automation.js";

// ========= 本地配置与设备标识 =========
const configPath = path.join(process.cwd(), "config.json");
const HANDSHAKE_PORT = Number(process.env.LOCAL_HANDSHAKE_PORT) || 41234;

interface WorkerLocalConfig {
    SERVER_URL?: string;
    WORKER_TOKEN?: string;
    MACHINE_ID?: string;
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
const MACHINE_ID =
    typeof initialConfig.MACHINE_ID === "string" && /^[a-zA-Z0-9_-]{6,128}$/.test(initialConfig.MACHINE_ID)
        ? initialConfig.MACHINE_ID
        : crypto.randomUUID();

if (initialConfig.MACHINE_ID !== MACHINE_ID) {
    saveLocalConfig({ ...initialConfig, MACHINE_ID });
}

let currentServerUrl =
    typeof initialConfig.SERVER_URL === "string" && initialConfig.SERVER_URL.trim()
        ? initialConfig.SERVER_URL.trim().replace(/\/+$/, "")
        : "";
let currentWorkerToken =
    typeof initialConfig.WORKER_TOKEN === "string" &&
    initialConfig.WORKER_TOKEN.trim() &&
    initialConfig.WORKER_TOKEN.trim() !== "wk-YOUR_TOKEN_HERE"
        ? initialConfig.WORKER_TOKEN.trim()
        : "";

let socket: ReturnType<typeof io> | null = null;
let registeredWorkerId: string | null = null;
let registeredWorkerName: string | null = null;
const activeFlowJobIds = new Set<string>();
const cancelledFlowJobIds = new Set<string>();
let maxFlowConcurrency = DEFAULT_FLOW_CONCURRENCY;
let pendingConnectWaiters: Array<(connected: boolean) => void> = [];

function resolvePendingWaiters(connected: boolean) {
    const waiters = pendingConnectWaiters;
    pendingConnectWaiters = [];
    for (const resolve of waiters) {
        try {
            resolve(connected);
        } catch {}
    }
}

console.log(`启动 CallGM 本地客户端 (设备ID: ${MACHINE_ID})...`);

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
        const res = await fetch(`${serverUrl.replace(/\/+$/, "")}/api/worker/media?path=${encodeURIComponent(relativePath)}`);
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
        MACHINE_ID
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
        console.log(`鉴权成功! 本机节点已上线: ${registeredWorkerName} (${registeredWorkerId})`);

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
                            currentLocalConfig = JSON.parse(fs.readFileSync(localConfigPath, "utf-8"));
                        } catch {}
                    }
                    const mergedConfig = { ...currentLocalConfig, ...parsedConfig };
                    fs.writeFileSync(localConfigPath, JSON.stringify(mergedConfig, null, 2));
                }
            } catch (err: any) {
                console.error("[配置] 写入本地参数失败:", err.message);
            }
        }

        resolvePendingWaiters(true);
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

    nextSocket.on("run_ai_video_task", async ({ id: jobId, data, userId, concurrency }: { id: string; data: any; userId: number; concurrency?: number }) => {
        const effectiveConcurrency = normalizeFlowConcurrency(concurrency ?? data?.flowConcurrency ?? maxFlowConcurrency);
        maxFlowConcurrency = effectiveConcurrency;
        if (activeFlowJobIds.has(jobId)) return;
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
        let downloadDirectory: string | undefined;

        try {
            downloadDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "callgm-flow-"));
            const tasks = (Array.isArray(data) ? data : data.tasks).map((task: object) => ({ ...task, downloadedFiles: [] }));
            const uploadedFiles = new Map<string, string>();
            const totalLoops = Math.max(1, tasks.reduce((sum: number, t: any) => sum + Math.max(1, parseInt(String(t?.count)) || 1), 0));
            const initialProgress = {
                completed: 0,
                total: totalLoops,
                status: "running",
                message: `🚀 本机已接收任务 (并发槽位 ${activeFlowJobIds.size}/${effectiveConcurrency})，正在进入队列...`
            };
            aiVideoJobProgress.set(jobId, initialProgress);
            if (nextSocket.connected) nextSocket.emit("ai_video_progress", { ...initialProgress, jobId });
            const result = await executeAiVideoBatch({ tasks, flowConcurrency: effectiveConcurrency }, jobId, userId, {
                serverUrl: currentServerUrl,
                downloadDirectory,
                onVideo: async (file) => {
                    if (cancelledFlowJobIds.has(jobId)) return;
                    const progress = aiVideoJobProgress.get(jobId);
                    if (progress) aiVideoJobProgress.set(jobId, { ...progress, message: "正在将电脑上的视频回传服务器…" });
                    const filename = path.basename(file);
                    const localPath = path.join(videoDownloadDir, String(userId), filename);
                    try {
                        const { size } = await fs.promises.stat(localPath);
                        const response = await postFlowResult(
                            `/api/worker/ai-video-result/${encodeURIComponent(jobId)}/${encodeURIComponent(filename)}`,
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
                    } catch (error) {
                        message = "有视频未能回传，生成的视频已保存在电脑客户端。";
                        console.error(`[FlowAI] 上传 ${filename} 失败:`, error);
                    }
                }
            });
            const progress = aiVideoJobProgress.get(jobId);
            if (progress?.status === "failed" && progress.message) {
                message = [progress.message, message].filter(Boolean).join("。");
            }
            for (const task of result.tasks) {
                const downloadedFiles = (task.downloadedFiles || []).flatMap((file: string) => uploadedFiles.get(file) || []);
                const expected = Math.max(1, parseInt(task.count) || 1);
                reports.push({ downloadedFiles, status: downloadedFiles.length === expected ? "completed" : "failed" });
            }
            if (!message && reports.some(report => report.status === "failed")) {
                message = "部分视频未能生成，请检查电脑上的 Flow 浏览器。";
            }
        } catch (error) {
            message = error instanceof Error ? error.message : String(error);
            console.error(`[FlowAI] 任务 ${jobId} 失败:`, error);
        } finally {
            try {
                const response = await postFlowResult(
                    `/api/worker/ai-video-finish/${encodeURIComponent(jobId)}`,
                    () => ({
                        method: "POST",
                        headers: { ...headers, "Content-Type": "application/json" },
                        body: JSON.stringify({ tasks: reports, message }),
                        signal: AbortSignal.timeout(20_000)
                    }),
                    jobId
                );
                if (!response.ok && !cancelledFlowJobIds.has(jobId)) throw new Error(`HTTP ${response.status}`);
            } catch (error) {
                console.error(`[FlowAI] 任务 ${jobId} 回执失败:`, error);
            } finally {
                aiVideoJobProgress.delete(jobId);
                cancelledAiVideoJobs.delete(jobId);
                cancelledFlowJobIds.delete(jobId);
                activeFlowJobIds.delete(jobId);
                if (nextSocket.connected) nextSocket.emit("ai_video_ready", { jobId });
                if (downloadDirectory) {
                    await fs.promises.rm(downloadDirectory, { recursive: true, force: true }).catch(console.error);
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

    if (req.method === "POST" && reqUrl === "/connect") {
        let rawBody = "";
        let tooLarge = false;
        req.on("data", (chunk) => {
            rawBody += chunk;
            if (rawBody.length > 64 * 1024) {
                tooLarge = true;
                req.destroy();
            }
        });
        req.on("end", async () => {
            if (tooLarge) {
                sendJson(res, 413, { ok: false, error: "Payload too large" });
                return;
            }
            try {
                const payload = JSON.parse(rawBody || "{}");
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
        });
        return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
});

handshakeServer.on("error", (err: any) => {
    console.warn(`[握手服务] 启动监听 127.0.0.1:${HANDSHAKE_PORT} 失败: ${err.message}`);
});

handshakeServer.listen(HANDSHAKE_PORT, "127.0.0.1", () => {
    console.log(`[握手服务] 已在本机就绪: http://127.0.0.1:${HANDSHAKE_PORT}`);
    if (currentServerUrl && currentWorkerToken) {
        void connectToServer(currentServerUrl, currentWorkerToken);
    } else {
        console.log("[等待登录] 请在浏览器打开 CallGM 并登录账号，本机客户端将自动连接服务器...");
    }
});
