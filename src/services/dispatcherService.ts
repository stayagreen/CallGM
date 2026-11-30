import { Server } from "socket.io";
import crypto from "node:crypto";
import db from "../db/db.js";
import path from "path";
import fs from "fs";
import {
  aiVideoJobProgress,
  aiVideoTaskDir,
  cancelledAiVideoJobs,
  captureFlowScreenshot,
  clearServerAiVideoDispatched,
  drainAndRestartFlowBrowser,
  getRunningServerAiVideoCount,
  getRunningServerAiVideoSummary,
  markServerAiVideoDispatched,
  MAX_FLOW_CONCURRENCY,
  normalizeFlowConcurrency,
  openLocalFlowLoginPage,
  probeFlowAccountHealth,
  registerServerPoolTaskCallback,
  triggerAiVideoWatcherScan
} from "../../ai_video_automation.js";
import {
  classifyFlowError,
  getTodayDateKey,
  isCdpOrBrowserCrashError,
  isFlowUnusualActivityError,
  normalizeSelfHealConfig,
  sanitizePoolGroup,
  type AiVideoSelfHealConfig,
  type FailoverLogEntry,
  type FlowExecutionStage,
  type FlowPoolErrorCategory,
  type FlowPoolState
} from "../lib/flowPoolErrorClassifier.js";
import { syncWorkerDist } from "../lib/workerDistSync.js";

export interface PoolNodeSnapshot {
  id: string;
  name: string;
  token: string;
  ip_address: string | null;
  status: string;
  worker_mode: 'pool' | 'personal';
  pool_group: string;
  pool_state: FlowPoolState;
  is_disabled: number;
  flow_concurrency: number;
  supported_concurrency: number;
  active_slots: number;
  active_summary: string;
  google_email: string | null;
  credits: number | null;
  low_credit_threshold: number;
  cooling_until: string | null;
  cooling_remaining_sec: number;
  last_error: string;
  success_count: number;
  fail_count: number;
  recovery_count: number;
  consecutive_transient_fails: number;
  last_recovery_at: string | null;
  last_seen: string | null;
  last_probe_at: string | null;
  connected: boolean;
  is_local_server?: boolean;
  capabilities: string[];
  config: Record<string, any>;
}

export interface PoolSummarySnapshot {
  onlineNodes: number;
  healthyNodes: number;
  busyNodes: number;
  alertNodes: number;
  recoverableNodes: number;
  totalNodes: number;
  activeSlots: number;
  totalSlots: number;
  freeSlots: number;
  totalCredits: number | null;
  todaySuccess: number;
  todayFail: number;
  poolGroups: string[];
  userPoolGroup: string;
}

export class DispatcherService {
  private io: Server | null = null;
  private connectedWorkers = new Map<string, string>(); // socket.id -> worker.token
  private pendingScreenshots = new Map<string, { resolve: (val: any) => void; timer: NodeJS.Timeout }>();
  private isProbingLocalServer = false;
  private isRecoveringLocalServer = false;
  private lastWorkerDistVersion: string | null = null;
  private otaPushHistory = new Map<string, { version: string; pushedAt: number }>();
  private otaWatchTimer: NodeJS.Timeout | null = null;
  private localServerCompletedSinceRestart = 0;
  private rateLimitHits = new Map<string, { count: number; lastAt: number }>();
  private creditRecheckRequestedAt = new Map<string, number>();

  public getSelfHealConfig(): AiVideoSelfHealConfig {
    let raw: Record<string, any> = {};
    try {
      const configRow = db.prepare('SELECT value FROM system_config WHERE key = ?').get('app_config') as any;
      if (configRow?.value) {
        raw = JSON.parse(configRow.value);
      } else {
        const configPath = path.join(process.cwd(), 'data', 'config.json');
        if (fs.existsSync(configPath)) {
          raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        }
      }
    } catch {}
    return normalizeSelfHealConfig(raw);
  }

  public broadcastSelfHealConfig() {
    if (!this.io) return;
    const cfg = this.getSelfHealConfig();
    for (const sid of this.connectedWorkers.keys()) {
      const sock = this.io.sockets.sockets.get(sid);
      if (sock && sock.connected) {
        sock.emit('worker:self_heal_config', cfg);
      }
    }
  }

  private getServerUrl(socket: any): string {
    if (process.env.APP_URL && process.env.APP_URL !== "MY_APP_URL" && process.env.APP_URL.trim() !== "") {
      return process.env.APP_URL.replace(/\/$/, "");
    }
    const host = socket?.handshake?.headers?.['x-forwarded-host'] || socket?.handshake?.headers?.host || 'localhost:3000';
    let protocol = 'http';
    if (socket?.handshake?.headers?.['x-forwarded-proto'] === 'https') {
      protocol = 'https';
    } else if (!host.includes('localhost') && !/^\d+\.\d+\.\d+\.\d+/.test(host.split(':')[0])) {
      protocol = 'https';
    }
    return `${protocol}://${host}`;
  }

  private getSocketByToken(token: string) {
    if (!this.io || !token) return null;
    for (const [sid, t] of this.connectedWorkers.entries()) {
      if (t === token) {
        return this.io.sockets.sockets.get(sid) || null;
      }
    }
    return null;
  }

  private getSocketByWorkerId(workerId: string) {
    const row = db.prepare('SELECT token FROM workers WHERE id = ?').get(workerId) as { token: string } | undefined;
    if (!row) return null;
    return this.getSocketByToken(row.token);
  }

  private parseCoolingRemainingSec(coolingUntil: string | null | undefined): number {
    if (!coolingUntil) return 0;
    const ts = Date.parse(coolingUntil);
    if (!Number.isFinite(ts)) return 0;
    const diff = Math.ceil((ts - Date.now()) / 1000);
    return diff > 0 ? diff : 0;
  }

  private computeEffectivePoolState(workerRow: any, isConnected: boolean, activeSlots: number): FlowPoolState {
    if (!isConnected) return 'offline';
    if (Number(workerRow.is_disabled) === 1) return 'disabled';
    if (workerRow.pool_state === 'recovering') return 'recovering';

    const coolingSec = this.parseCoolingRemainingSec(workerRow.cooling_until);
    if (coolingSec > 0) return 'cooling';

    // Auto-clear expired cooling state in DB
    if (workerRow.pool_state === 'cooling' && coolingSec === 0) {
      try {
        db.prepare('UPDATE workers SET pool_state = ?, cooling_until = NULL WHERE id = ?').run('online', workerRow.id);
        workerRow.pool_state = 'online';
        workerRow.cooling_until = null;
      } catch {}
    }

    if (workerRow.pool_state === 'need_auth') return 'need_auth';

    const threshold = Number.isFinite(Number(workerRow.low_credit_threshold))
      ? Math.max(0, Number(workerRow.low_credit_threshold))
      : 20;
    const credits = workerRow.credits !== null && workerRow.credits !== undefined && Number.isFinite(Number(workerRow.credits))
      ? Number(workerRow.credits)
      : null;

    if ((credits !== null && credits < threshold) || workerRow.pool_state === 'low_credits') {
      return 'low_credits';
    }

    const limit = normalizeFlowConcurrency(workerRow.flow_concurrency ?? 2);
    if (activeSlots >= limit) return 'busy';

    return 'online';
  }

  private ensureTodayStats(workerRow: any): { success: number; fail: number } {
    const today = getTodayDateKey();
    if (workerRow.stats_date !== today) {
      try {
        db.prepare('UPDATE workers SET success_count = 0, fail_count = 0, stats_date = ? WHERE id = ?').run(today, workerRow.id);
      } catch {}
      return { success: 0, fail: 0 };
    }
    return {
      success: Number(workerRow.success_count) || 0,
      fail: Number(workerRow.fail_count) || 0
    };
  }

  private recordWorkerStats(workerId: string, outcome: 'success' | 'fail', lastError?: string) {
    try {
      const row = db.prepare('SELECT id, stats_date, success_count, fail_count FROM workers WHERE id = ?').get(workerId) as any;
      if (!row) return;
      const today = getTodayDateKey();
      const baseSuccess = row.stats_date === today ? (Number(row.success_count) || 0) : 0;
      const baseFail = row.stats_date === today ? (Number(row.fail_count) || 0) : 0;
      if (outcome === 'success') {
        db.prepare('UPDATE workers SET success_count = ?, fail_count = ?, stats_date = ?, last_error = NULL WHERE id = ?')
          .run(baseSuccess + 1, baseFail, today, workerId);
      } else {
        db.prepare('UPDATE workers SET success_count = ?, fail_count = ?, stats_date = ?, last_error = ? WHERE id = ?')
          .run(baseSuccess, baseFail + 1, today, (lastError || '').slice(0, 300), workerId);
      }
    } catch (e) {
      console.error('[Dispatcher] Failed to record worker stats:', e);
    }
  }

  public attach(httpServer: any) {
    this.io = new Server(httpServer, {
      cors: { origin: "*" },
      maxHttpBufferSize: 1e8 // 100MB
    });
    this.startWorkerDistAutoPushWatcher();

    this.io.on("connection", (socket) => {
      console.log(`[Dispatcher] New connection: ${socket.id}`);

      socket.on("register", (data: {
        token: string;
        flowVideo?: boolean;
        activeFlowJobId?: string;
        activeFlowJobIds?: string[];
        flowConcurrency?: number;
        workerMode?: 'pool' | 'personal';
        poolGroup?: string;
        hostname?: string;
        workerVersion?: string;
      }) => {
        const workerRow = db.prepare('SELECT * FROM workers WHERE token = ?').get(data.token) as any;
        if (!workerRow) {
          socket.emit("auth_error", "Invalid token");
          socket.disconnect();
          return;
        }

        socket.data.flowVideo = data.flowVideo === true;
        socket.data.workerId = workerRow.id;
        socket.data.workerName = workerRow.name;
        socket.data.workerVersion = typeof data.workerVersion === 'string' && data.workerVersion.trim()
          ? data.workerVersion.trim().slice(0, 64)
          : null;
        const supportsMultiFlow = Array.isArray(data.activeFlowJobIds);
        socket.data.supportedFlowConcurrency = supportsMultiFlow
          ? normalizeFlowConcurrency(data.flowConcurrency ?? MAX_FLOW_CONCURRENCY)
          : 1;
        const reportedFlowIds = supportsMultiFlow
          ? data.activeFlowJobIds!.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : (typeof data.activeFlowJobId === 'string' && data.activeFlowJobId ? [data.activeFlowJobId] : []);
        const flowJobIds = new Set<string>(socket.data.flowVideo ? reportedFlowIds : []);
        socket.data.flowJobIds = flowJobIds;

        // 清理同一 token 的历史僵尸连接，避免派单发往已失效的旧 socket
        for (const [oldSid, oldToken] of this.connectedWorkers.entries()) {
          if (oldToken === data.token && oldSid !== socket.id) {
            this.connectedWorkers.delete(oldSid);
            const oldSocket = this.io?.sockets.sockets.get(oldSid);
            if (oldSocket && oldSocket.connected) {
              try { oldSocket.disconnect(true); } catch {}
            }
          }
        }

        this.connectedWorkers.set(socket.id, data.token);

        // Determine worker_mode (preserve admin override; auto_* desktop pairs default to personal)
        const existingMode = workerRow.worker_mode === 'pool' || workerRow.worker_mode === 'personal'
          ? workerRow.worker_mode
          : (String(workerRow.id).startsWith('auto_') ? 'personal' : (data.workerMode === 'personal' ? 'personal' : 'pool'));
        const existingGroup = workerRow.pool_group
          ? sanitizePoolGroup(workerRow.pool_group)
          : sanitizePoolGroup(data.poolGroup);
        const effectiveConcurrency = normalizeFlowConcurrency(workerRow.flow_concurrency ?? 2);

        const otherRunning = db.prepare("SELECT COUNT(*) as count FROM tasks WHERE worker_id = ? AND status = 'running' AND type != 'ai_video'").get(workerRow.id) as { count: number } | undefined;
        const ip = socket.handshake.address;
        const wasRecovering = workerRow.pool_state === 'recovering';
        if (wasRecovering) {
          workerRow.pool_state = Number(workerRow.is_disabled) === 1 ? 'disabled' : 'online';
        }
        const nextPoolState = this.computeEffectivePoolState(workerRow, true, flowJobIds.size);

        db.prepare(`
          UPDATE workers
          SET status = ?, ip_address = ?, last_seen = CURRENT_TIMESTAMP,
              worker_mode = ?, pool_group = ?, flow_concurrency = ?,
              pool_state = ?, active_slots = ?,
              last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END
          WHERE id = ?
        `).run(
          flowJobIds.size > 0 || (otherRunning && otherRunning.count > 0) ? 'running' : 'idle',
          ip,
          existingMode,
          existingGroup,
          effectiveConcurrency,
          nextPoolState,
          flowJobIds.size,
          wasRecovering ? 1 : 0,
          workerRow.id
        );

        // Handle orphaned AI video tasks from a worker restart (auto-failover if pool task!)
        if (socket.data.flowVideo) {
          const runningFlowRows = db.prepare(`SELECT id FROM tasks WHERE type = 'ai_video' AND worker_id = ? AND status = 'running'`).all(workerRow.id) as { id: string }[];
          for (const row of runningFlowRows) {
            if (!flowJobIds.has(row.id)) {
              const outcome = this.handleAiVideoTaskOutcome(row.id, workerRow.id, 'failed', '客户端节点已重启，原任务中断', 'TRANSIENT');
              if (!outcome.requeuedToPool) {
                db.prepare(`UPDATE tasks SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
                  .run('电脑客户端已重启，请重新提交任务。', row.id);
              }
            }
          }
        }

        socket.emit("registered", {
          workerId: workerRow.id,
          name: workerRow.name,
          workerConfig: workerRow.config,
          flowConcurrency: effectiveConcurrency,
          workerMode: existingMode,
          poolGroup: existingGroup,
          selfHealConfig: this.getSelfHealConfig()
        });
        console.log(`[Dispatcher] Worker registered: ${workerRow.name} (${workerRow.id}), mode=${existingMode}, group=${existingGroup}, flowConcurrency=${effectiveConcurrency}${socket.data.workerVersion ? `, version=${socket.data.workerVersion}` : ''}`);
        this.maybePushUpdateToSocket(socket, workerRow.id, workerRow.name, '检测到服务端节点代码已更新，自动热更新');
        this.poke();
      });

      socket.on("heartbeat", () => {
        const token = this.connectedWorkers.get(socket.id);
        if (token) {
          db.prepare('UPDATE workers SET last_seen = CURRENT_TIMESTAMP WHERE token = ?').run(token);
        }
      });

      socket.on("worker:health_report", (report: {
        browserConnected?: boolean;
        workspaceReady?: boolean;
        needsAuth?: boolean;
        authReason?: string;
        googleEmail?: string | null;
        credits?: number | null;
        creditConfidence?: 'high' | 'low' | 'none';
        creditSource?: string;
        currentUrl?: string;
        activeSlots?: number;
        maxConcurrency?: number;
        activeSummary?: string;
        probedAt?: number;
      }) => {
        const token = this.connectedWorkers.get(socket.id);
        if (!token || !report || typeof report !== 'object') return;
        const workerRow = db.prepare('SELECT * FROM workers WHERE token = ?').get(token) as any;
        if (!workerRow) return;

        const flowJobIds = socket.data.flowJobIds as Set<string> | undefined;
        const liveActiveSlots = flowJobIds ? flowJobIds.size : (Number(report.activeSlots) || 0);
        const activeSummary = typeof report.activeSummary === 'string' ? report.activeSummary.slice(0, 240) : '';
        this.applyHealthReportToWorker(workerRow, report, liveActiveSlots, activeSummary);
      });

      socket.on("worker:recovery_state", (payload: { state?: string; reason?: string }) => {
        const token = this.connectedWorkers.get(socket.id);
        if (!token || !payload) return;
        const workerRow = db.prepare('SELECT id, name FROM workers WHERE token = ?').get(token) as any;
        if (!workerRow) return;
        const reason = typeof payload.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim().slice(0, 240)
          : '正在安全重启受控浏览器以自愈恢复...';
        if (payload.state === 'recovering') {
          db.prepare('UPDATE workers SET pool_state = ?, last_error = ?, last_seen = CURRENT_TIMESTAMP WHERE id = ?')
            .run('recovering', reason, workerRow.id);
          console.log(`[PoolSelfHeal] 节点 ${workerRow.name} (${workerRow.id}) 进入自愈重启状态: ${reason}`);
        }
      });

      socket.on("worker:self_update_status", (payload: {
        state?: 'updating' | 'failed';
        targetVersion?: string;
        message?: string;
        error?: string;
      }) => {
        const token = this.connectedWorkers.get(socket.id);
        if (!token || !payload) return;
        const workerRow = db.prepare('SELECT id, name, is_disabled FROM workers WHERE token = ?').get(token) as any;
        if (!workerRow) return;
        if (payload.state === 'updating') {
          const msg = (typeof payload.message === 'string' && payload.message.trim()
            ? payload.message.trim()
            : `正在自动热更新至 ${payload.targetVersion || '最新版'}...`).slice(0, 240);
          db.prepare('UPDATE workers SET pool_state = ?, last_error = ?, last_seen = CURRENT_TIMESTAMP WHERE id = ?')
            .run('recovering', msg, workerRow.id);
          console.log(`[WorkerOTA] 节点 ${workerRow.name} (${workerRow.id}) 开始自动热更新: ${msg}`);
        } else if (payload.state === 'failed') {
          const errMsg = (typeof payload.error === 'string' && payload.error.trim()
            ? `自动更新失败：${payload.error.trim()}`
            : '自动更新失败，将继续使用当前版本运行').slice(0, 240);
          db.prepare(`
            UPDATE workers
            SET pool_state = CASE WHEN is_disabled = 1 THEN 'disabled' ELSE 'online' END,
                last_error = ?,
                last_seen = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(errMsg, workerRow.id);
          console.warn(`[WorkerOTA] 节点 ${workerRow.name} (${workerRow.id}) ${errMsg}`);
          this.poke();
        }
      });

      socket.on("worker:recovery_complete", (payload: {
        ok?: boolean;
        reason?: string;
        triggeredBy?: string;
        error?: string;
        probe?: {
          browserConnected?: boolean;
          workspaceReady?: boolean;
          needsAuth?: boolean;
          authReason?: string;
          googleEmail?: string | null;
          credits?: number | null;
          creditConfidence?: 'high' | 'low' | 'none';
          creditSource?: string;
        };
      }) => {
        const token = this.connectedWorkers.get(socket.id);
        if (!token || !payload) return;
        const workerRow = db.prepare('SELECT * FROM workers WHERE token = ?').get(token) as any;
        if (!workerRow) return;

        const flowJobIds = socket.data.flowJobIds as Set<string> | undefined;
        const liveActiveSlots = flowJobIds ? flowJobIds.size : 0;

        if (payload.ok) {
          db.prepare(`
            UPDATE workers
            SET pool_state = CASE WHEN is_disabled = 1 THEN 'disabled' ELSE 'online' END,
                consecutive_transient_fails = 0,
                consecutive_recovery_fails = 0,
                recovery_count = COALESCE(recovery_count, 0) + 1,
                last_recovery_at = CURRENT_TIMESTAMP,
                last_error = NULL,
                cooling_until = NULL,
                last_seen = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(workerRow.id);
          console.log(`[PoolSelfHeal] ✅ 节点 ${workerRow.name} (${workerRow.id}) 受控浏览器自愈重启成功，已恢复接单`);
          const freshRow = db.prepare('SELECT * FROM workers WHERE id = ?').get(workerRow.id) as any;
          if (freshRow && payload.probe && typeof payload.probe === 'object') {
            this.applyHealthReportToWorker(freshRow, payload.probe, liveActiveSlots, '');
          }
          this.poke();
        } else {
          const nextRecoveryFails = (Number(workerRow.consecutive_recovery_fails) || 0) + 1;
          const errText = (typeof payload.error === 'string' && payload.error.trim()
            ? payload.error.trim()
            : '受控浏览器自愈重启失败').slice(0, 260);
          if (nextRecoveryFails >= 2) {
            const coolingUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
            db.prepare(`
              UPDATE workers
              SET pool_state = 'cooling',
                  cooling_until = ?,
                  consecutive_recovery_fails = ?,
                  last_error = ?,
                  last_seen = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(coolingUntil, nextRecoveryFails, `连续 ${nextRecoveryFails} 次受控浏览器自愈重启失败，请人工检查（${errText}）`, workerRow.id);
          } else {
            db.prepare(`
              UPDATE workers
              SET pool_state = CASE WHEN is_disabled = 1 THEN 'disabled' ELSE 'online' END,
                  consecutive_recovery_fails = ?,
                  last_error = ?,
                  last_seen = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(nextRecoveryFails, errText, workerRow.id);
          }
          console.warn(`[PoolSelfHeal] ⚠️ 节点 ${workerRow.name} (${workerRow.id}) 自愈重启失败 (第 ${nextRecoveryFails} 次): ${errText}`);
        }
      });

      socket.on("worker:screenshot_result", (payload: {
        requestId?: string;
        ok?: boolean;
        imageBase64?: string;
        url?: string;
        title?: string;
        capturedAt?: number;
        error?: string;
      }) => {
        if (!this.connectedWorkers.has(socket.id) || !payload || typeof payload.requestId !== 'string') return;
        const pending = this.pendingScreenshots.get(payload.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingScreenshots.delete(payload.requestId);

        const safeBase64 = typeof payload.imageBase64 === 'string' && /^[A-Za-z0-9+/=\r\n]+$/.test(payload.imageBase64)
          ? payload.imageBase64
          : undefined;
        pending.resolve({
          ok: Boolean(payload.ok && safeBase64),
          imageBase64: safeBase64,
          url: typeof payload.url === 'string' ? payload.url.slice(0, 500) : '',
          title: typeof payload.title === 'string' ? payload.title.slice(0, 200) : '',
          capturedAt: typeof payload.capturedAt === 'number' ? payload.capturedAt : Date.now(),
          error: typeof payload.error === 'string' ? payload.error.slice(0, 300) : (!safeBase64 ? '未获取到有效截屏数据' : undefined)
        });
      });

      socket.on("task_status", (data: { jobId: string, progress: any, status: string }) => {
        if (db.prepare("SELECT 1 FROM tasks WHERE id = ? AND type = 'ai_video'").get(data.jobId)) return;
        import("../../automation.js").then(({ jobProgress }) => {
          if (data.status === 'completed' || data.status === 'error' || data.status === 'failed') {
            try {
              const task = db.prepare('SELECT status, worker_id FROM tasks WHERE id = ?').get(data.jobId) as any;
              const finalStatus = (task && task.status === 'paused') ? 'paused' : data.status;

              if (finalStatus !== 'completed') {
                db.prepare('UPDATE tasks SET status = ?, status_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(finalStatus, data.progress.message || '', data.jobId);
              } else {
                if (data.progress && data.progress.taskData) {
                  db.prepare('UPDATE tasks SET status = ?, progress = 100, data = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
                    finalStatus,
                    JSON.stringify(data.progress.taskData),
                    data.jobId
                  );
                } else {
                  db.prepare('UPDATE tasks SET status = ?, progress = 100, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(finalStatus, data.jobId);
                }
              }

              if (task && task.worker_id) {
                const otherRunning = db.prepare('SELECT COUNT(*) as count FROM tasks WHERE worker_id = ? AND status = ? AND id != ?').get(task.worker_id, 'running', data.jobId) as any;
                if (!otherRunning || otherRunning.count === 0) {
                  db.prepare('UPDATE workers SET status = ? WHERE id = ?').run('idle', task.worker_id);
                }
              }
            } catch (e) {}
            jobProgress.delete(data.jobId);
          } else {
            jobProgress.set(data.jobId, data.progress);
          }
        }).catch(err => {
          console.error("[Dispatcher] Failed to pass jobProgress", err);
        });
      });

      socket.on('ai_video_progress', (data: { jobId: string; completed: number; total: number; message?: string }) => {
        const flowJobIds = socket.data.flowJobIds as Set<string> | undefined;
        if (!this.connectedWorkers.has(socket.id) || !data || !flowJobIds?.has(data.jobId) ||
            !Number.isFinite(data.completed) || !Number.isFinite(data.total)) return;
        if (!db.prepare("SELECT 1 FROM tasks WHERE id = ? AND status = 'running'").get(data.jobId)) return;
        aiVideoJobProgress.set(data.jobId, {
          status: 'running', completed: Math.max(0, Math.min(data.completed, data.total)), total: data.total,
          message: typeof data.message === 'string' ? data.message.slice(0, 500) : undefined
        });
      });

      socket.on('ai_video_ready', (data: { jobId: string }) => {
        const token = this.connectedWorkers.get(socket.id);
        const flowJobIds = socket.data.flowJobIds as Set<string> | undefined;
        if (!token || !data || typeof data.jobId !== 'string' || !flowJobIds?.has(data.jobId)) return;
        aiVideoJobProgress.delete(data.jobId);
        flowJobIds.delete(data.jobId);

        const workerRow = db.prepare('SELECT * FROM workers WHERE token = ?').get(token) as any;
        // If the task is still marked running (i.e., /api/worker/ai-video-finish never arrived), treat as failed & allow failover
        const stillRunning = workerRow
          ? db.prepare(`SELECT id FROM tasks WHERE id = ? AND status = 'running' AND worker_id = ?`).get(data.jobId, workerRow.id)
          : undefined;
        if (stillRunning && workerRow) {
          const outcome = this.handleAiVideoTaskOutcome(data.jobId, workerRow.id, 'failed', '服务器未收到客户端的任务完成回执', 'TRANSIENT');
          if (!outcome.requeuedToPool) {
            db.prepare(`UPDATE tasks SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'running'`)
              .run('服务器未收到客户端的任务完成回执。', data.jobId);
          }
        }

        if (workerRow) {
          const otherRunning = db.prepare("SELECT COUNT(*) as count FROM tasks WHERE worker_id = ? AND status = 'running' AND id != ?").get(workerRow.id, data.jobId) as { count: number } | undefined;
          const nextPoolState = this.computeEffectivePoolState(workerRow, true, flowJobIds.size);
          db.prepare("UPDATE workers SET status = ?, pool_state = ?, active_slots = ? WHERE id = ?")
            .run(flowJobIds.size === 0 && (!otherRunning || otherRunning.count === 0) ? 'idle' : 'running', nextPoolState, flowJobIds.size, workerRow.id);
        }
        this.poke();
      });

      socket.on('ai_video_rejected', (data: { jobId: string; reason?: string }) => {
        const token = this.connectedWorkers.get(socket.id);
        const flowJobIds = socket.data.flowJobIds as Set<string> | undefined;
        if (!token || !data || typeof data.jobId !== 'string') return;
        flowJobIds?.delete(data.jobId);
        aiVideoJobProgress.delete(data.jobId);
        db.prepare(`UPDATE tasks SET status = 'pending', worker_id = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'running' AND worker_id = (SELECT id FROM workers WHERE token = ?)`)
          .run(data.jobId, token);
        console.warn(`[Dispatcher] Worker rejected AI VIDEO ${data.jobId} (${data.reason || 'busy'}), requeued as pending.`);
        this.poke();
      });

      socket.on("xhs_publish_progress", (data: { noteId: number, status: string, progress: number, message: string, url?: string, errorMessage?: string }) => {
        import("../../xhs_automation.js").then(({ xhsProgressMap }) => {
          xhsProgressMap.set(data.noteId, {
            id: data.noteId,
            status: data.status as any,
            progress: data.progress,
            message: data.message
          });
          if (data.status === 'success') {
            db.prepare("UPDATE xhs_notes SET publish_status = 'success', publish_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(data.url || '', data.noteId);
          } else if (data.status === 'failed') {
            db.prepare("UPDATE xhs_notes SET publish_status = 'failed', error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(data.errorMessage || '', data.noteId);
          }
        }).catch(err => {
          console.error("[Dispatcher] Failed to pass xhs_publish_progress", err);
        });
      });

      socket.on("disconnect", () => {
        try {
          const token = this.connectedWorkers.get(socket.id);
          if (token) {
            this.connectedWorkers.delete(socket.id);
            const workerRow = db.prepare('SELECT id, name FROM workers WHERE token = ?').get(token) as { id: string; name: string } | undefined;
            const flowJobIds = socket.data.flowJobIds as Set<string> | undefined;
            db.prepare("UPDATE workers SET status = ?, pool_state = ?, active_slots = 0, active_summary = '' WHERE token = ?")
              .run('offline', 'offline', token);

            if (flowJobIds && workerRow) {
              for (const jobId of flowJobIds) {
                aiVideoJobProgress.delete(jobId);
                const stillRunning = db.prepare(`SELECT id FROM tasks WHERE id = ? AND type = 'ai_video' AND status = 'running' AND worker_id = ?`).get(jobId, workerRow.id);
                if (stillRunning) {
                  const outcome = this.handleAiVideoTaskOutcome(jobId, workerRow.id, 'failed', '虚拟机节点离线断开连接', 'TRANSIENT');
                  if (!outcome.requeuedToPool) {
                    db.prepare(`UPDATE tasks SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'running'`)
                      .run(`执行节点 ${workerRow.name} 已离线断开连接`, jobId);
                  }
                }
              }
            }
            console.log(`[Dispatcher] Worker disconnected: ${workerRow?.name || token}`);
          }
        } catch (err) {
          console.error('[Dispatcher] Error handling worker disconnect:', err);
        }
      });
    });

    // Register server-side pool outcome callback so local-server-id shares full stats & failover
    registerServerPoolTaskCallback((jobId, outcome, errorMsg, meta) => {
      const res = this.handleAiVideoTaskOutcome(jobId, 'local-server-id', outcome, errorMsg, undefined, meta);
      if (outcome === 'completed') {
        setTimeout(() => { void this.probeLocalServerHealth(false); }, 2500);
      }
      return res;
    });

    // 启动后自动校准本机服务器状态：若已入池且当前处于 low_credits / 积分未知，自动允许拉起受控 Chrome 并打开 Flow 完成开机复检
    setTimeout(() => { void this.runStartupLocalServerHealthCheck(); }, 5000);
    setTimeout(() => { void this.runStartupLocalServerHealthCheck(true); }, 30_000);
    setInterval(() => { void this.probeLocalServerHealth(false, false, false); }, 90_000);

    // 每 4 分钟自动对空闲中的 low_credits 或积分未知节点发起高可信头像复检，积分充足时自动恢复在线接单
    setInterval(() => {
      void this.autoRecheckLowCreditNodes();
    }, 4 * 60 * 1000);

    // Background loop dispatching pending tasks & clearing expired cooldowns
    setInterval(() => this.dispatchLoop(), 2000);
  }

  private async runStartupLocalServerHealthCheck(retryOnlyIfLowOrUnknown = false): Promise<void> {
    try {
      const row = db.prepare('SELECT id, worker_mode, is_disabled, pool_state, credits, low_credit_threshold FROM workers WHERE id = ?').get('local-server-id') as any;
      if (!row || Number(row.is_disabled) === 1) return;
      if (getRunningServerAiVideoCount() > 0) return;

      const threshold = Number.isFinite(Number(row.low_credit_threshold))
        ? Math.max(0, Number(row.low_credit_threshold))
        : 20;
      const credits = row.credits !== null && row.credits !== undefined && Number.isFinite(Number(row.credits))
        ? Number(row.credits)
        : null;
      const needsCreditRecovery =
        row.pool_state === 'low_credits' ||
        credits === null ||
        credits < threshold;

      if (retryOnlyIfLowOrUnknown && !needsCreditRecovery) return;

      const shouldAutoLaunch = row.worker_mode === 'pool' && needsCreditRecovery;
      if (shouldAutoLaunch) {
        console.log(`[号池探针] 本机服务器启动自检：当前状态=${row.pool_state} 积分=${credits ?? '未知'}，自动拉起受控浏览器打开 Flow 核验真实余额...`);
      }
      await this.probeLocalServerHealth(shouldAutoLaunch, true, false);
    } catch (err: any) {
      console.warn('[号池探针] 本机服务器启动自检异常:', err?.message || err);
    }
  }

  private requestHighConfidenceCreditRecheck(workerId: string, minIntervalMs = 2 * 60 * 1000) {
    const now = Date.now();
    const last = this.creditRecheckRequestedAt.get(workerId) || 0;
    if (now - last < minIntervalMs) return;
    this.creditRecheckRequestedAt.set(workerId, now);

    if (workerId === 'local-server-id') {
      if (getRunningServerAiVideoCount() === 0) {
        void this.probeLocalServerHealth(false, true, false);
      }
      return;
    }
    const sock = this.getSocketByWorkerId(workerId);
    if (sock && sock.connected) {
      const activeIds = sock.data.flowJobIds as Set<string> | undefined;
      if (!activeIds || activeIds.size === 0) {
        sock.emit('worker:probe_now', { allowLaunch: false, allowMenuPeek: true, bringToFront: false });
      }
    }
  }

  private async autoRecheckLowCreditNodes(): Promise<void> {
    try {
      const rows = db.prepare(`
        SELECT id, name, worker_mode, pool_state, credits, is_disabled
        FROM workers
        WHERE is_disabled = 0
          AND (pool_state = 'low_credits' OR (pool_state = 'online' AND credits IS NULL))
      `).all() as any[];

      for (const row of rows) {
        const allowAutoLaunch = row.worker_mode === 'pool' && row.pool_state === 'low_credits';
        if (row.id === 'local-server-id') {
          if (getRunningServerAiVideoCount() === 0) {
            void this.probeLocalServerHealth(allowAutoLaunch, true, false);
          }
          continue;
        }
        const sock = this.getSocketByWorkerId(row.id);
        if (!sock || !sock.connected) continue;
        const activeIds = sock.data.flowJobIds as Set<string> | undefined;
        if (activeIds && activeIds.size > 0) continue;
        this.creditRecheckRequestedAt.set(row.id, Date.now());
        sock.emit('worker:probe_now', { allowLaunch: allowAutoLaunch, allowMenuPeek: true, bringToFront: false });
      }
    } catch {}
  }

  private applyHealthReportToWorker(
    workerRow: any,
    report: {
      browserConnected?: boolean;
      workspaceReady?: boolean;
      needsAuth?: boolean;
      authReason?: string;
      googleEmail?: string | null;
      credits?: number | null;
      creditConfidence?: 'high' | 'low' | 'none';
      creditSource?: string;
    },
    liveActiveSlots: number,
    activeSummary: string
  ) {
    const googleEmail = typeof report.googleEmail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(report.googleEmail.trim())
      ? report.googleEmail.trim().slice(0, 120).toLowerCase()
      : workerRow.google_email;

    const threshold = Number.isFinite(Number(workerRow.low_credit_threshold))
      ? Math.max(0, Number(workerRow.low_credit_threshold))
      : 20;

    const existingCredits =
      workerRow.credits !== null && workerRow.credits !== undefined && Number.isFinite(Number(workerRow.credits))
        ? Number(workerRow.credits)
        : null;

    const hasIncomingCredits =
      typeof report.credits === 'number' &&
      Number.isFinite(report.credits) &&
      report.credits >= 0 &&
      report.credits <= 10_000_000;
    const incomingCredits = hasIncomingCredits ? Math.floor(report.credits!) : null;
    const confidence = report.creditConfidence || (hasIncomingCredits ? 'high' : 'none');
    const source = typeof report.creditSource === 'string' ? report.creditSource : '';
    const isMenuConfirmed = source === 'avatar-menu' || source === 'avatar-menu-diff' || source === 'iframe-popup';

    // 防重启掉零/单次消耗误杀保护：
    // 1. 低可信度来源（DOM 猜测 / 磁盘缓存）绝不允许将健康节点打成 low_credits，也不允许用更低值覆盖已有正常余额；
    // 2. 即便是 API 突然报 < threshold，若库里原本余额健康且未经过头像菜单二次确认，则先保留原余额并立刻触发一次高可信复检！
    let reportedCredits: number | null = existingCredits;
    let allowTriggerLowCredits = false;
    let shouldRequestRecheck = false;

    if (incomingCredits !== null) {
      if (confidence === 'high') {
        if (
          incomingCredits < threshold &&
          existingCredits !== null &&
          existingCredits >= threshold &&
          !isMenuConfirmed &&
          liveActiveSlots === 0
        ) {
          const lastRecheck = this.creditRecheckRequestedAt.get(workerRow.id) || 0;
          if (Date.now() - lastRecheck > 90_000) {
            // 首次突变掉零：先保留原余额，立刻触发头像弹窗二次确认
            reportedCredits = existingCredits;
            allowTriggerLowCredits = false;
            shouldRequestRecheck = true;
            console.warn(
              `[号池探针] 节点 ${workerRow.name} 积分从 ${existingCredits} 突降至 ${incomingCredits} (${source || 'api'})，先保留原值并触发高可信复检防误杀`
            );
          } else {
            reportedCredits = incomingCredits;
            allowTriggerLowCredits = true;
          }
        } else {
          reportedCredits = incomingCredits;
          allowTriggerLowCredits = true;
        }
      } else {
        // low confidence: 仅在库里原本无余额且读数正常时作为展示初值，绝不触发 low_credits 停机
        if (existingCredits === null && incomingCredits >= threshold) {
          reportedCredits = incomingCredits;
        }
        if (incomingCredits < threshold || workerRow.pool_state === 'low_credits') {
          shouldRequestRecheck = true;
        }
      }
    } else if (workerRow.pool_state === 'low_credits' && liveActiveSlots === 0) {
      // 当前仍挂着 low_credits 且静默探针未读到余额，请求一次空闲高可信复检以尝试自愈
      shouldRequestRecheck = true;
    }

    const prevState: FlowPoolState = workerRow.pool_state || 'online';
    let nextState: FlowPoolState = prevState;
    let nextError: string | null = workerRow.last_error || null;

    if (Number(workerRow.is_disabled) === 1) {
      nextState = 'disabled';
    } else if (workerRow.pool_state === 'recovering') {
      // 正在排空重启自愈中的节点不因定时探针被误覆盖回 online
      nextState = 'recovering';
    } else if (report.needsAuth === true) {
      nextState = 'need_auth';
      nextError = typeof report.authReason === 'string' && report.authReason.trim()
        ? report.authReason.trim().slice(0, 240)
        : 'Google 账号需要重新登录或人机验证';
    } else if (allowTriggerLowCredits && reportedCredits !== null && reportedCredits < threshold) {
      nextState = 'low_credits';
      nextError = `剩余积分不足 (${reportedCredits} < 阈值 ${threshold})`;
    } else {
      if (nextState === 'need_auth' && report.workspaceReady === true) {
        nextState = 'online';
        nextError = null;
      }
      if (nextState === 'low_credits' && reportedCredits !== null && reportedCredits >= threshold) {
        nextState = 'online';
        nextError = null;
        console.log(`[号池探针] ✅ 节点 ${workerRow.name} 积分已核验充足 (${reportedCredits} >= ${threshold})，自动解除积分不足告警并恢复在线接单`);
      }
      const coolingSec = this.parseCoolingRemainingSec(workerRow.cooling_until);
      if (coolingSec > 0) {
        nextState = 'cooling';
      } else if (nextState !== 'need_auth' && nextState !== 'low_credits') {
        const limit = normalizeFlowConcurrency(workerRow.flow_concurrency ?? 2);
        nextState = liveActiveSlots >= limit ? 'busy' : 'online';
      }
    }

    db.prepare(`
      UPDATE workers
      SET google_email = ?, credits = ?, pool_state = ?, last_error = ?,
          active_slots = ?, active_summary = ?, last_probe_at = CURRENT_TIMESTAMP, last_seen = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(googleEmail, reportedCredits, nextState, nextError, liveActiveSlots, activeSummary, workerRow.id);

    if (prevState === 'low_credits' && nextState === 'online') {
      this.poke();
    }
    if (shouldRequestRecheck && liveActiveSlots === 0) {
      this.requestHighConfidenceCreditRecheck(workerRow.id);
    }
  }

  public async probeLocalServerHealth(
    allowLaunch = false,
    allowMenuPeek = false,
    bringToFront = false
  ): Promise<{
    browserConnected: boolean;
    workspaceReady: boolean;
    needsAuth: boolean;
    authReason: string;
    googleEmail: string | null;
    credits: number | null;
    creditConfidence?: 'high' | 'low' | 'none';
    creditSource?: string;
    currentUrl?: string;
  } | null> {
    if (this.isProbingLocalServer) {
      // 若管理员手动点击「检测」恰好撞上后台定时检测，短暂等待上一轮结束再执行本次带拉起/置前的检测
      if (bringToFront || allowLaunch) {
        const waitUntil = Date.now() + 8000;
        while (this.isProbingLocalServer && Date.now() < waitUntil) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      if (this.isProbingLocalServer) return null;
    }
    this.isProbingLocalServer = true;
    try {
      const workerRow = db.prepare('SELECT * FROM workers WHERE id = ?').get('local-server-id') as any;
      if (!workerRow) return null;
      const activeSlots = getRunningServerAiVideoCount();
      const probe = await probeFlowAccountHealth({
        port: 9222,
        allowLaunch,
        allowMenuPeek: allowMenuPeek && activeSlots === 0,
        bringToFront: bringToFront && activeSlots === 0
      });
      const activeSummary = getRunningServerAiVideoSummary();
      this.applyHealthReportToWorker(workerRow, probe, activeSlots, activeSummary);
      return probe;
    } catch (err: any) {
      console.warn('[号池探针] 本机服务器健康检测异常:', err?.message || err);
      return null;
    } finally {
      this.isProbingLocalServer = false;
    }
  }

  public poke() {
    this.dispatchLoop();
  }

  public sendCommandToWorker(token: string, action: string) {
    if (!this.io) return;
    const socket = this.getSocketByToken(token);
    if (socket) {
      console.log(`[Dispatcher] Sending admin command '${action}' to worker ${token}`);
      socket.emit('admin_command', { action });
    } else {
      console.log(`[Dispatcher] Worker ${token} is not connected. Command '${action}' ignored.`);
    }
  }

  public async triggerWorkerProbe(
    workerId: string,
    allowLaunch = false,
    allowMenuPeek = true,
    bringToFront = false
  ): Promise<{
    ok: boolean;
    mode?: 'local' | 'remote';
    probe?: any;
    poolState?: string;
    credits?: number | null;
    error?: string;
  }> {
    if (workerId === 'local-server-id') {
      const probe = await this.probeLocalServerHealth(allowLaunch, allowMenuPeek, bringToFront);
      const updatedRow = db.prepare('SELECT pool_state, credits, google_email, last_error FROM workers WHERE id = ?').get('local-server-id') as any;
      return {
        ok: true,
        mode: 'local',
        probe,
        poolState: updatedRow?.pool_state || 'online',
        credits: updatedRow?.credits !== null && updatedRow?.credits !== undefined ? Number(updatedRow.credits) : null
      };
    }
    const socket = this.getSocketByWorkerId(workerId);
    if (!socket) {
      return { ok: false, error: '该节点当前离线，无法触发实时检测' };
    }
    socket.emit('worker:probe_now', { allowLaunch, allowMenuPeek, bringToFront });
    return { ok: true, mode: 'remote' };
  }

  public async triggerOpenFlow(workerId: string): Promise<{ ok: boolean; error?: string }> {
    if (workerId === 'local-server-id') {
      const res = await openLocalFlowLoginPage(9222);
      if (res.ok) {
        setTimeout(() => { void this.probeLocalServerHealth(false); }, 1800);
      }
      return res;
    }
    const socket = this.getSocketByWorkerId(workerId);
    if (!socket || !socket.connected) {
      return { ok: false, error: '该节点当前离线，无法远程打开 Flow 浏览器' };
    }
    socket.emit('worker:open_flow');
    return { ok: true };
  }

  public async triggerWorkerBrowserRecovery(
    workerId: string,
    reason = '节点异常触发安全自愈重启',
    triggeredBy: 'server' | 'manual' = 'server'
  ): Promise<{ ok: boolean; error?: string }> {
    const safeReason = String(reason || '正在安全重启受控浏览器').slice(0, 240);

    if (workerId === 'local-server-id') {
      if (this.isRecoveringLocalServer) {
        return { ok: true };
      }
      this.isRecoveringLocalServer = true;
      try {
        db.prepare('UPDATE workers SET pool_state = ?, last_error = ? WHERE id = ?')
          .run('recovering', safeReason, 'local-server-id');
      } catch {}

      void (async () => {
        try {
          const res = await drainAndRestartFlowBrowser(9222, safeReason);
          if (res.ok) {
            this.localServerCompletedSinceRestart = 0;
            db.prepare(`
              UPDATE workers
              SET pool_state = CASE WHEN is_disabled = 1 THEN 'disabled' ELSE 'online' END,
                  consecutive_transient_fails = 0,
                  consecutive_recovery_fails = 0,
                  recovery_count = COALESCE(recovery_count, 0) + 1,
                  last_recovery_at = CURRENT_TIMESTAMP,
                  last_error = NULL,
                  cooling_until = NULL
              WHERE id = 'local-server-id'
            `).run();
            await this.probeLocalServerHealth(false);
            this.poke();
          } else {
            const row = db.prepare('SELECT consecutive_recovery_fails FROM workers WHERE id = ?').get('local-server-id') as any;
            const fails = (Number(row?.consecutive_recovery_fails) || 0) + 1;
            const errMsg = (res.error || '本机受控浏览器重启失败').slice(0, 260);
            if (fails >= 2) {
              const coolingUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
              db.prepare(`
                UPDATE workers SET pool_state = 'cooling', cooling_until = ?, consecutive_recovery_fails = ?, last_error = ?
                WHERE id = 'local-server-id'
              `).run(coolingUntil, fails, `连续 ${fails} 次受控浏览器重启失败，请人工检查（${errMsg}）`);
            } else {
              db.prepare(`
                UPDATE workers SET pool_state = CASE WHEN is_disabled = 1 THEN 'disabled' ELSE 'online' END,
                  consecutive_recovery_fails = ?, last_error = ?
                WHERE id = 'local-server-id'
              `).run(fails, errMsg);
            }
          }
        } catch (err: any) {
          console.error('[PoolSelfHeal] 本机服务器受控浏览器自愈异常:', err?.message || err);
        } finally {
          this.isRecoveringLocalServer = false;
        }
      })();
      return { ok: true };
    }

    const socket = this.getSocketByWorkerId(workerId);
    if (!socket || !socket.connected) {
      return { ok: false, error: '该节点当前离线，无法触发受控浏览器安全重启' };
    }

    try {
      db.prepare('UPDATE workers SET pool_state = ?, last_error = ? WHERE id = ?')
        .run('recovering', safeReason, workerId);
    } catch {}
    socket.emit('worker:recover_browser', { reason: safeReason, triggeredBy });
    console.log(`[PoolSelfHeal] 已向节点 ${workerId} 下发受控浏览器安全重启指令 (${triggeredBy}): ${safeReason}`);
    return { ok: true };
  }

  public pushWorkerSettings(workerId: string): boolean {
    if (workerId === 'local-server-id') return true;
    const row = db.prepare('SELECT token, flow_concurrency, pool_group, worker_mode FROM workers WHERE id = ?').get(workerId) as any;
    if (!row) return false;
    const socket = this.getSocketByToken(row.token);
    if (!socket) return false;
    socket.emit('worker:update_settings', {
      flowConcurrency: normalizeFlowConcurrency(row.flow_concurrency ?? 2),
      poolGroup: sanitizePoolGroup(row.pool_group),
      workerMode: row.worker_mode === 'personal' ? 'personal' : 'pool'
    });
    return true;
  }

  private getLatestServerWorkerVersion(): string {
    try {
      const { version } = syncWorkerDist(process.cwd());
      if (version && version !== 'missing') {
        this.lastWorkerDistVersion = version;
        return version;
      }
    } catch (err: any) {
      console.warn('[WorkerOTA] 同步 worker_dist 失败:', err?.message || err);
    }
    return this.lastWorkerDistVersion || '';
  }

  private maybePushUpdateToSocket(
    socket: any,
    workerId: string,
    workerName: string,
    reason: string,
    force = false
  ): boolean {
    if (!socket || !socket.connected) return false;
    const workerVersion = typeof socket.data?.workerVersion === 'string' ? socket.data.workerVersion.trim() : '';
    if (!workerVersion) return false; // 旧版未支持 OTA 的节点，不推送无效事件
    const serverVersion = this.getLatestServerWorkerVersion();
    if (!serverVersion || workerVersion === serverVersion) return false;

    const prev = this.otaPushHistory.get(workerId);
    if (!force && prev && prev.version === serverVersion && Date.now() - prev.pushedAt < 5 * 60 * 1000) {
      return false;
    }
    this.otaPushHistory.set(workerId, { version: serverVersion, pushedAt: Date.now() });
    socket.emit('worker:self_update', {
      version: serverVersion,
      reason
    });
    console.log(`[WorkerOTA] 已向节点 ${workerName} (${workerId}) 推送自动更新 (${workerVersion} -> ${serverVersion})`);
    return true;
  }

  public broadcastWorkerUpdate(
    reason = '检测到服务端节点代码已更新，自动热更新',
    force = false
  ): { serverVersion: string; pushedCount: number; skippedLegacyCount: number } {
    const serverVersion = this.getLatestServerWorkerVersion();
    if (!this.io || !serverVersion) {
      return { serverVersion, pushedCount: 0, skippedLegacyCount: 0 };
    }
    let pushedCount = 0;
    let skippedLegacyCount = 0;
    for (const [sid] of this.connectedWorkers.entries()) {
      const sock = this.io.sockets.sockets.get(sid);
      if (!sock || !sock.connected) continue;
      const wVer = typeof sock.data?.workerVersion === 'string' ? sock.data.workerVersion.trim() : '';
      if (!wVer) {
        skippedLegacyCount++;
        continue;
      }
      if (wVer !== serverVersion) {
        const pushed = this.maybePushUpdateToSocket(
          sock,
          String(sock.data?.workerId || sid),
          String(sock.data?.workerName || sock.data?.workerId || sid),
          reason,
          force
        );
        if (pushed) pushedCount++;
      }
    }
    return { serverVersion, pushedCount, skippedLegacyCount };
  }

  private startWorkerDistAutoPushWatcher() {
    if (this.otaWatchTimer) return;
    this.getLatestServerWorkerVersion();
    this.otaWatchTimer = setInterval(() => {
      try {
        const prevVersion = this.lastWorkerDistVersion;
        const { changed, version } = syncWorkerDist(process.cwd());
        if (version && version !== 'missing') {
          this.lastWorkerDistVersion = version;
          const versionChanged = Boolean(prevVersion && prevVersion !== version);
          if (changed || versionChanged) {
            console.log(`[WorkerOTA] 检测到服务端节点代码变更 (${prevVersion || 'init'} -> ${version})，自动广播更新指令...`);
          }
          this.broadcastWorkerUpdate('检测到服务端节点代码已更新，自动热更新', versionChanged);
        }
      } catch (err: any) {
        console.warn('[WorkerOTA] 周期检查节点版本异常:', err?.message || err);
      }
    }, 60_000);
    this.otaWatchTimer.unref?.();
  }

  public requestWorkerScreenshot(workerId: string): Promise<{
    ok: boolean;
    imageBase64?: string;
    url?: string;
    title?: string;
    capturedAt?: number;
    error?: string;
  }> {
    if (workerId === 'local-server-id') {
      return captureFlowScreenshot({ port: 9222 });
    }
    const socket = this.getSocketByWorkerId(workerId);
    if (!socket || !socket.connected) {
      return Promise.resolve({ ok: false, error: '该节点当前不在线，无法获取实时截屏' });
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingScreenshots.delete(requestId);
        resolve({ ok: false, error: '截屏请求超时（15 秒），请确认节点已升级至最新版并正常运行' });
      }, 15_000);

      this.pendingScreenshots.set(requestId, { resolve, timer });
      socket.emit('worker:capture_screenshot', { requestId });
    });
  }

  public getAdminPoolNodes(): PoolNodeSnapshot[] {
    const rows = db.prepare(`
      SELECT * FROM workers
      ORDER BY CASE WHEN id = 'local-server-id' THEN 0 ELSE 1 END, created_at ASC
    `).all() as any[];
    return rows.map((row) => {
      const isLocalServer = row.id === 'local-server-id';
      const socket = isLocalServer ? null : this.getSocketByToken(row.token);
      const connected = isLocalServer ? true : Boolean(socket && socket.connected);
      const flowJobIds = socket?.data?.flowJobIds as Set<string> | undefined;
      const activeSlots = isLocalServer
        ? getRunningServerAiVideoCount()
        : (connected && flowJobIds ? flowJobIds.size : 0);
      const supportedConcurrency = isLocalServer
        ? MAX_FLOW_CONCURRENCY
        : (connected && typeof socket?.data?.supportedFlowConcurrency === 'number'
            ? socket.data.supportedFlowConcurrency
            : normalizeFlowConcurrency(row.flow_concurrency ?? 2));
      const poolState = this.computeEffectivePoolState(row, connected, activeSlots);
      const stats = this.ensureTodayStats(row);

      let capabilities: string[] = [];
      try { capabilities = JSON.parse(row.capabilities || '[]'); } catch {}
      let config: Record<string, any> = {};
      try { config = JSON.parse(row.config || '{}'); } catch {}

      return {
        id: row.id,
        name: row.name,
        token: row.token,
        ip_address: row.ip_address || (isLocalServer ? '127.0.0.1' : null),
        status: connected ? (activeSlots > 0 ? 'running' : 'idle') : 'offline',
        worker_mode: row.worker_mode === 'personal' ? 'personal' : 'pool',
        pool_group: sanitizePoolGroup(row.pool_group),
        pool_state: poolState,
        is_disabled: Number(row.is_disabled) === 1 ? 1 : 0,
        flow_concurrency: normalizeFlowConcurrency(row.flow_concurrency ?? 2),
        supported_concurrency: supportedConcurrency,
        active_slots: activeSlots,
        active_summary: isLocalServer
          ? (getRunningServerAiVideoSummary() || String(row.active_summary || ''))
          : (connected ? String(row.active_summary || '') : ''),
        google_email: row.google_email || null,
        credits: row.credits !== null && row.credits !== undefined && Number.isFinite(Number(row.credits)) ? Number(row.credits) : null,
        low_credit_threshold: Number.isFinite(Number(row.low_credit_threshold)) ? Number(row.low_credit_threshold) : 20,
        cooling_until: row.cooling_until || null,
        cooling_remaining_sec: this.parseCoolingRemainingSec(row.cooling_until),
        last_error: String(row.last_error || ''),
        success_count: stats.success,
        fail_count: stats.fail,
        recovery_count: Number(row.recovery_count) || 0,
        consecutive_transient_fails: Number(row.consecutive_transient_fails) || 0,
        last_recovery_at: row.last_recovery_at || null,
        last_seen: row.last_seen || null,
        last_probe_at: row.last_probe_at || null,
        connected,
        is_local_server: isLocalServer,
        capabilities,
        config
      };
    });
  }

  public getPoolSummary(userPoolGroup = 'default', includeCredits = false): PoolSummarySnapshot {
    const allNodes = this.getAdminPoolNodes().filter(n => n.worker_mode === 'pool');
    const groupSet = new Set<string>(['default']);
    for (const n of allNodes) {
      if (n.pool_group) groupSet.add(n.pool_group);
    }

    const effectiveGroup = sanitizePoolGroup(userPoolGroup, true);
    const scopedNodes = effectiveGroup === 'all'
      ? allNodes
      : allNodes.filter(n => n.pool_group === effectiveGroup);

    let onlineNodes = 0;
    let healthyNodes = 0;
    let busyNodes = 0;
    let alertNodes = 0;
    let recoverableNodes = 0;
    let activeSlots = 0;
    let totalSlots = 0;
    let totalCredits = 0;
    let hasCreditsData = false;
    let todaySuccess = 0;
    let todayFail = 0;

    for (const node of scopedNodes) {
      todaySuccess += node.success_count;
      todayFail += node.fail_count;
      if (node.credits !== null) {
        totalCredits += node.credits;
        hasCreditsData = true;
      }
      if (node.connected) {
        onlineNodes++;
        if (node.pool_state === 'online' || node.pool_state === 'busy') {
          healthyNodes++;
          const limit = Math.min(node.flow_concurrency, node.supported_concurrency);
          totalSlots += limit;
          activeSlots += Math.min(node.active_slots, limit);
          if (node.pool_state === 'busy') busyNodes++;
        } else if (node.pool_state === 'recovering') {
          recoverableNodes++;
        } else if (node.pool_state === 'need_auth' || node.pool_state === 'low_credits' || node.pool_state === 'cooling') {
          alertNodes++;
          if (node.pool_state === 'cooling') {
            recoverableNodes++;
          }
        }
      }
    }

    return {
      onlineNodes,
      healthyNodes,
      busyNodes,
      alertNodes,
      recoverableNodes,
      totalNodes: scopedNodes.length,
      activeSlots,
      totalSlots,
      freeSlots: Math.max(0, totalSlots - activeSlots),
      totalCredits: includeCredits && hasCreditsData ? totalCredits : null,
      todaySuccess,
      todayFail,
      poolGroups: Array.from(groupSet),
      userPoolGroup: effectiveGroup
    };
  }

  public selectBestPoolWorker(poolGroup: string, triedWorkerIds: string[] = []): {
    workerId: string;
    workerName: string;
    maxConcurrency: number;
  } | null {
    const triedSet = new Set(triedWorkerIds);
    const effectiveGroup = sanitizePoolGroup(poolGroup, true);
    const nodes = this.getAdminPoolNodes();

    let best: { node: PoolNodeSnapshot; score: number; limit: number } | null = null;

    for (const node of nodes) {
      if (node.worker_mode !== 'pool') continue;
      if (!node.connected) continue;
      if (node.is_disabled === 1) continue;
      if (triedSet.has(node.id)) continue;
      if (effectiveGroup !== 'all' && node.pool_group !== effectiveGroup) continue;
      if (node.pool_state !== 'online' && node.pool_state !== 'busy') continue;

      if (node.id !== 'local-server-id') {
        const socket = this.getSocketByToken(node.token);
        if (!socket || !socket.data.flowVideo) continue;
      }

      const limit = Math.max(1, Math.min(node.flow_concurrency, node.supported_concurrency));
      const freeSlots = limit - node.active_slots;
      if (freeSlots <= 0) continue;

      const totalToday = node.success_count + node.fail_count;
      const successRate = totalToday > 0 ? node.success_count / totalToday : 0.85;
      const creditBonus = Math.min(200, (node.credits ?? 500) * 0.05);
      const score = freeSlots * 100 + creditBonus + successRate * 60 - node.fail_count * 5;

      if (!best || score > best.score) {
        best = { node, score, limit };
      }
    }

    if (!best) return null;
    return {
      workerId: best.node.id,
      workerName: best.node.name,
      maxConcurrency: best.limit
    };
  }

  public handleAiVideoTaskOutcome(
    jobId: string,
    workerId: string,
    outcome: 'completed' | 'failed',
    errorMsg = '',
    explicitCategory?: FlowPoolErrorCategory,
    meta?: { lastErrorStage?: FlowExecutionStage; updatedTaskData?: any; resultFiles?: string[] }
  ): { finalStatus: 'completed' | 'failed' | 'requeued'; requeuedToPool: boolean } {
    const taskRow = db.prepare('SELECT id, data, status, retry_count, tried_workers, failover_log, user_id, result_files FROM tasks WHERE id = ?').get(jobId) as any;
    const workerRow = db.prepare('SELECT id, name, pool_group, worker_mode, consecutive_transient_fails, consecutive_recovery_fails, pool_state FROM workers WHERE id = ?').get(workerId) as any;
    const workerName = workerRow?.name || workerId;
    const selfHeal = this.getSelfHealConfig();

    let failoverLog: FailoverLogEntry[] = [];
    try {
      const parsed = JSON.parse(taskRow?.failover_log || '[]');
      if (Array.isArray(parsed)) failoverLog = parsed;
    } catch {}

    let triedWorkers: string[] = [];
    try {
      const parsed = JSON.parse(taskRow?.tried_workers || '[]');
      if (Array.isArray(parsed)) triedWorkers = parsed.filter((x): x is string => typeof x === 'string');
    } catch {}

    if (outcome === 'completed') {
      this.recordWorkerStats(workerId, 'success');
      this.rateLimitHits.delete(workerId);
      try {
        // 任务真实成功即证明节点健康可用：自动清除误判导致的 cooling / need_auth / 历史报错
        db.prepare(`
          UPDATE workers
          SET consecutive_transient_fails = 0,
              consecutive_recovery_fails = 0,
              cooling_until = NULL,
              last_error = NULL,
              pool_state = CASE
                WHEN is_disabled = 1 THEN 'disabled'
                WHEN pool_state IN ('cooling', 'need_auth', 'low_credits') THEN 'online'
                ELSE pool_state
              END
          WHERE id = ?
        `).run(workerId);
      } catch {}
      failoverLog.push({
        workerId,
        workerName,
        status: 'completed',
        at: Date.now()
      });
      if (taskRow) {
        db.prepare('UPDATE tasks SET failover_log = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(JSON.stringify(failoverLog), jobId);
      }
      // 本机服务器空闲定期重启（清理长时间运行的 Chrome 内存）
      if (workerId === 'local-server-id') {
        this.localServerCompletedSinceRestart++;
        if (
          selfHeal.aiVideoAutoRestartBrowser &&
          selfHeal.aiVideoIdleRestartThreshold > 0 &&
          this.localServerCompletedSinceRestart >= selfHeal.aiVideoIdleRestartThreshold &&
          getRunningServerAiVideoCount() === 0
        ) {
          void this.triggerWorkerBrowserRecovery(
            'local-server-id',
            `已连续完成 ${this.localServerCompletedSinceRestart} 条任务，空闲定期重启释放内存`,
            'server'
          );
        }
      }
      return { finalStatus: 'completed', requeuedToPool: false };
    }

    // Failure path
    const classified = classifyFlowError(errorMsg);
    const category: FlowPoolErrorCategory = explicitCategory || classified.category;
    const shouldFailover = category !== 'POLICY_BLOCKED';
    const shortLabel =
      category === 'POLICY_BLOCKED' ? '内容受限' :
      category === 'AUTH_REQUIRED' ? '需登录/验证' :
      category === 'OUT_OF_CREDITS' ? '积分不足' :
      category === 'RATE_LIMITED' ? '触发限流' :
      classified.shortLabel;

    this.recordWorkerStats(workerId, 'fail', errorMsg || shortLabel);

    // Update worker pool health state based on fault category
    if (category === 'AUTH_REQUIRED') {
      db.prepare('UPDATE workers SET pool_state = ?, last_error = ? WHERE id = ?')
        .run('need_auth', (errorMsg || '账号需重新登录或人机验证').slice(0, 300), workerId);
      // 触发一次立即探针校验：若节点页面实际正常则立刻自动解除告警
      if (workerId === 'local-server-id') {
        void this.probeLocalServerHealth(false, false);
      } else {
        const sock = this.getSocketByWorkerId(workerId);
        if (sock && sock.connected) {
          sock.emit('worker:probe_now');
        }
      }
    } else if (category === 'OUT_OF_CREDITS') {
      db.prepare('UPDATE workers SET pool_state = ?, last_error = ? WHERE id = ?')
        .run('low_credits', (errorMsg || '账号积分不足').slice(0, 300), workerId);
    } else if (category === 'RATE_LIMITED') {
      const nowMs = Date.now();
      if (isFlowUnusualActivityError(errorMsg)) {
        // 重建干净标签页后依然触发「异常活动」风控：立即短暂冷却 3 分钟避免硬撞风控，任务自动转移给池里其他健康节点
        const coolingUntil = new Date(nowMs + 3 * 60 * 1000).toISOString();
        db.prepare('UPDATE workers SET pool_state = ?, cooling_until = ?, last_error = ? WHERE id = ?')
          .run('cooling', coolingUntil, '重建标签后仍触发异常活动风控，冷却 3 分钟后自动恢复', workerId);
      } else {
        // 防止单次偶发抖动直接熔断整个节点：3 分钟内连续 2 次真正限流才进入 90 秒冷却
        const prev = this.rateLimitHits.get(workerId);
        const nextHits = prev && (nowMs - prev.lastAt) <= 3 * 60 * 1000 ? prev.count + 1 : 1;
        this.rateLimitHits.set(workerId, { count: nextHits, lastAt: nowMs });
        if (nextHits >= 2) {
          const coolingUntil = new Date(nowMs + 90 * 1000).toISOString();
          db.prepare('UPDATE workers SET pool_state = ?, cooling_until = ?, last_error = ? WHERE id = ?')
            .run('cooling', coolingUntil, (errorMsg || '连续触发 Flow 限流，冷却 90 秒后自动恢复').slice(0, 300), workerId);
        } else {
          db.prepare('UPDATE workers SET last_error = ? WHERE id = ?')
            .run((errorMsg || '偶发限流提示（节点保持在线，若再次触发将短暂冷却）').slice(0, 300), workerId);
        }
      }
    } else if (category === 'TRANSIENT') {
      const nextConsecutive = (Number(workerRow?.consecutive_transient_fails) || 0) + 1;
      const recoveryFails = Number(workerRow?.consecutive_recovery_fails) || 0;
      try {
        db.prepare('UPDATE workers SET consecutive_transient_fails = ? WHERE id = ?').run(nextConsecutive, workerId);
      } catch {}

      const cdpCrash = isCdpOrBrowserCrashError(errorMsg);
      const shouldAutoRecoverNode =
        selfHeal.aiVideoAutoRestartBrowser &&
        recoveryFails < 2 &&
        workerRow?.pool_state !== 'recovering' &&
        (cdpCrash || nextConsecutive >= 2);

      if (shouldAutoRecoverNode) {
        const recoverReason = cdpCrash
          ? '检测到受控浏览器异常断开，自动安全重启恢复'
          : `连续 ${nextConsecutive} 次任务瞬态异常，后台排空重启受控浏览器`;
        void this.triggerWorkerBrowserRecovery(workerId, recoverReason, 'server');
      }
    }

    if (!triedWorkers.includes(workerId)) triedWorkers.push(workerId);
    failoverLog.push({
      workerId,
      workerName,
      status: 'failed',
      category,
      reason: shortLabel,
      at: Date.now()
    });

    if (!taskRow) {
      return { finalStatus: 'failed', requeuedToPool: false };
    }

    let taskData: any = {};
    try { taskData = JSON.parse(taskRow.data || '{}'); } catch {}

    const isPoolTask = taskData.executionTarget === 'pool';
    const maxAttempts = Math.max(1, selfHeal.aiVideoMaxAutoRetries + 1);

    if (isPoolTask && shouldFailover && triedWorkers.length < maxAttempts) {
      const userRow = db.prepare('SELECT pool_group FROM users WHERE id = ?').get(taskRow.user_id) as { pool_group?: string } | undefined;
      const effectiveGroup = sanitizePoolGroup(taskData.poolGroup || userRow?.pool_group || 'default', true);

      // Check if another healthy pool node exists in the same pool group (even if momentarily busy)
      const allPoolCandidates = this.getAdminPoolNodes().filter(
        (n) =>
          n.worker_mode === 'pool' &&
          n.connected &&
          n.is_disabled === 0 &&
          !triedWorkers.includes(n.id) &&
          (effectiveGroup === 'all' || n.pool_group === effectiveGroup) &&
          (n.pool_state === 'online' || n.pool_state === 'busy')
      );

      if (allPoolCandidates.length > 0) {
        // 子任务级精准补跑：保留已完成的子任务成品，仅将未完成子任务切换到健康节点补跑
        let nextDataToSave = meta?.updatedTaskData || taskData;
        if (nextDataToSave && typeof nextDataToSave === 'object' && !Array.isArray(nextDataToSave)) {
          nextDataToSave = { ...nextDataToSave, preserveCompletedSubtasks: true };
        }
        const savedResultFiles: string[] = Array.isArray(meta?.resultFiles)
          ? meta.resultFiles
          : (() => { try { return JSON.parse(taskRow.result_files || '[]'); } catch { return []; } })();
        const hasPartialSaved = savedResultFiles.length > 0;
        const maxRetriesLabel = Math.max(1, maxAttempts - 1);
        const failoverMessage = hasPartialSaved
          ? `节点 ${workerName}（${shortLabel}），已保留 ${savedResultFiles.length} 条成品并切换至健康节点补跑剩余子任务 (${triedWorkers.length}/${maxRetriesLabel})`
          : `节点 ${workerName}（${shortLabel}），已自动切换至其他健康节点重试 (${triedWorkers.length}/${maxRetriesLabel})`;

        db.prepare(`
          UPDATE tasks
          SET status = 'pending', worker_id = NULL,
              data = ?,
              result_files = ?,
              retry_count = COALESCE(retry_count, 0) + 1,
              tried_workers = ?, failover_log = ?, error = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          JSON.stringify(nextDataToSave),
          JSON.stringify(savedResultFiles),
          JSON.stringify(triedWorkers),
          JSON.stringify(failoverLog),
          failoverMessage,
          jobId
        );

        aiVideoJobProgress.delete(jobId);
        console.log(`[PoolFailover] Task ${jobId} failed on ${workerName} (${category}, partialSaved=${savedResultFiles.length}), requeuing to healthy VM pool (${allPoolCandidates.length} candidates).`);
        setTimeout(() => this.poke(), 350);
        return { finalStatus: 'requeued', requeuedToPool: true };
      }
    }

    db.prepare('UPDATE tasks SET tried_workers = ?, failover_log = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify(triedWorkers), JSON.stringify(failoverLog), jobId);

    return { finalStatus: 'failed', requeuedToPool: false };
  }

  public sendXhsPublishToWorker(token: string, payload: any) {
    if (!this.io) return false;
    const socket = this.getSocketByToken(token);
    if (socket) {
      console.log(`[Dispatcher] Sending xhs_publish to worker ${token}, noteId=${payload.noteId}`);
      socket.emit('run_xhs_publish', payload);
      return true;
    }
    return false;
  }

  public getWorkerSupportedFlowConcurrency(workerId: string): number | null {
    const socket = this.getSocketByWorkerId(workerId);
    if (!socket) return null;
    return typeof socket.data.supportedFlowConcurrency === 'number' ? socket.data.supportedFlowConcurrency : 1;
  }

  private countAiVideoLoops(data: any): number {
    const list = Array.isArray(data) ? data : (Array.isArray(data?.tasks) ? data.tasks : []);
    const total = list.reduce((sum: number, item: any) => sum + Math.max(1, parseInt(String(item?.count)) || 1), 0);
    return Math.max(1, total);
  }

  private dispatchAiVideoToWorker(
    workerId: string,
    task: { id: string; user_id: number },
    data: any,
    maxFlowConcurrency: number,
    isPoolDispatch = false,
    preferPoolFailover = false
  ): boolean {
    const worker = db.prepare("SELECT id, name, token, status, is_disabled, pool_state, flow_concurrency FROM workers WHERE id = ? AND status != 'offline'").get(workerId) as any;
    if (!worker) return false;
    if (isPoolDispatch && Number(worker.is_disabled) === 1) return false;
    if (worker.pool_state === 'recovering') return false;

    const socket = this.getSocketByToken(worker.token);
    if (!socket || !socket.data.flowVideo) return false;

    const supportedConcurrency = typeof socket.data.supportedFlowConcurrency === 'number'
      ? socket.data.supportedFlowConcurrency
      : 1;
    const effectiveLimit = Math.max(1, Math.min(maxFlowConcurrency, supportedConcurrency));

    const flowJobIds: Set<string> = socket.data.flowJobIds instanceof Set
      ? socket.data.flowJobIds
      : (socket.data.flowJobIds = new Set<string>());
    if (flowJobIds.has(task.id) || flowJobIds.size >= effectiveLimit) return false;

    flowJobIds.add(task.id);
    const nextPoolState: FlowPoolState = flowJobIds.size >= effectiveLimit ? 'busy' : 'online';
    db.transaction(() => {
      db.prepare("UPDATE tasks SET status = 'running', worker_id = ?, error = NULL WHERE id = ?").run(workerId, task.id);
      db.prepare("UPDATE workers SET status = 'running', pool_state = ?, active_slots = ? WHERE id = ?").run(nextPoolState, flowJobIds.size, workerId);
    })();

    const label = isPoolDispatch
      ? `已调度至号池节点 [${worker.name}] (并发槽位 ${flowJobIds.size}/${effectiveLimit})，正在启动...`
      : `已下发至本机客户端 [${worker.name}] (并发槽位 ${flowJobIds.size}/${effectiveLimit})，正在启动...`;

    aiVideoJobProgress.set(task.id, {
      completed: 0,
      total: this.countAiVideoLoops(data),
      status: 'running',
      message: label
    });
    console.log(`[Dispatcher] -> Dispatched AI VIDEO ${task.id} to ${isPoolDispatch ? 'POOL ' : ''}worker ${worker.name} (${flowJobIds.size}/${effectiveLimit})`);
    const selfHealConfig = this.getSelfHealConfig();
    socket.emit('run_ai_video_task', {
      id: task.id,
      userId: task.user_id,
      data: {
        ...data,
        selfHealConfig,
        preferPoolFailover
      },
      concurrency: effectiveLimit,
      selfHealConfig,
      preferPoolFailover
    });
    return true;
  }

  private isDispatching = false;

  private async dispatchLoop() {
    if (this.isDispatching) return;
    this.isDispatching = true;
    try {
      // 1. Read global config
      const configRow = db.prepare('SELECT value FROM system_config WHERE key = ?').get('app_config') as any;
      let config: any = { dispatchStrategy: 'all', globalConcurrency: 3 };

      if (configRow) {
        try {
          const dbConfig = JSON.parse(configRow.value);
          config = { ...config, ...dbConfig };
        } catch (e) {
          console.error("[Dispatcher] Failed to parse config from DB", e);
        }
      } else {
        const configPath = path.join(process.cwd(), 'data', 'config.json');
        if (fs.existsSync(configPath)) {
          try {
            const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            config = { ...config, ...fileConfig };
          } catch (e) {}
        }
      }

      // 2. Find pending tasks
      const pendingTasks = db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at ASC LIMIT 50').all('pending') as any[];
      if (pendingTasks.length === 0) {
        this.isDispatching = false;
        return;
      }

      // 3. Count current running jobs separately
      const counts = db.prepare('SELECT type, COUNT(*) as count FROM tasks WHERE status = ? GROUP BY type').all('running') as any[];
      let runningImageCount = 0;
      counts.forEach(c => {
        if (c.type === 'image') runningImageCount = c.count;
      });

      const maxImage = config.globalConcurrency || 10;
      let runningServerAiVideoCount = getRunningServerAiVideoCount();

      for (const task of pendingTasks) {
        let dispatched = false;
        const taskData = JSON.parse(task.data);
        const strategy = config.dispatchStrategy || 'all';

        if (task.type === 'video') {
          // Video rendering always runs on server
        } else if (task.type === 'ai_video') {
          const user = db.prepare('SELECT role, bound_worker_id, pool_group FROM users WHERE id = ?').get(task.user_id) as
            { role: string; bound_worker_id?: string; pool_group?: string } | undefined;
          const executionTarget = taskData.executionTarget || 'local';

          if (executionTarget === 'pool') {
            let triedWorkers: string[] = [];
            try {
              const parsed = JSON.parse(task.tried_workers || '[]');
              if (Array.isArray(parsed)) triedWorkers = parsed;
            } catch {}

            const requestedGroup = user?.role === 'admin' && taskData.poolGroup
              ? sanitizePoolGroup(taskData.poolGroup, true)
              : sanitizePoolGroup(user?.pool_group || 'default', true);

            const best = this.selectBestPoolWorker(requestedGroup, triedWorkers);
            if (best) {
              // 检查是否还有其他健康备选节点，用于决定“快速切机 + 后台自愈”还是“单机原地重启自愈”
              const siblingHealthyCandidates = this.getAdminPoolNodes().filter(
                (n) =>
                  n.worker_mode === 'pool' &&
                  n.connected &&
                  n.is_disabled === 0 &&
                  n.id !== best.workerId &&
                  !triedWorkers.includes(n.id) &&
                  (requestedGroup === 'all' || n.pool_group === requestedGroup) &&
                  (n.pool_state === 'online' || n.pool_state === 'busy')
              );
              const preferPoolFailover = siblingHealthyCandidates.length > 0;
              const selfHealConfig = this.getSelfHealConfig();

              if (best.workerId === 'local-server-id') {
                try {
                  const userTaskDir = path.join(aiVideoTaskDir, String(task.user_id));
                  if (!fs.existsSync(userTaskDir)) fs.mkdirSync(userTaskDir, { recursive: true });
                  const payloadForServer = {
                    ...taskData,
                    executionTarget: 'pool',
                    flowConcurrency: best.maxConcurrency,
                    userId: task.user_id,
                    selfHealConfig,
                    preferPoolFailover
                  };
                  fs.writeFileSync(path.join(userTaskDir, `${task.id}.json`), JSON.stringify(payloadForServer, null, 2));
                  markServerAiVideoDispatched(task.id);
                  db.prepare('UPDATE tasks SET status = ?, worker_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
                    .run('running', 'local-server-id', task.id);
                  runningServerAiVideoCount++;
                  aiVideoJobProgress.set(task.id, {
                    completed: 0,
                    total: this.countAiVideoLoops(taskData),
                    status: 'running',
                    message: `已分配至号池节点「${best.workerName}」(${runningServerAiVideoCount}/${best.maxConcurrency})，正在启动...`
                  });
                  triggerAiVideoWatcherScan();
                  console.log(`[Dispatcher] -> Dispatched POOL AI VIDEO ${task.id} to local-server-id (${best.workerName}).`);
                } catch (err: any) {
                  console.error(`[Dispatcher] Failed to dispatch pool task ${task.id} to local-server-id:`, err?.message || err);
                }
              } else {
                this.dispatchAiVideoToWorker(best.workerId, task, taskData, best.maxConcurrency, true, preferPoolFailover);
              }
            }
            continue;
          } else if (executionTarget === 'server') {
            if (user?.role !== 'admin') continue;
          } else {
            const targetWorkerId =
              (typeof taskData.targetWorkerId === 'string' && taskData.targetWorkerId && taskData.targetWorkerId !== 'local-server-id')
                ? taskData.targetWorkerId
                : (user?.bound_worker_id && user.bound_worker_id !== 'local-server-id' ? user.bound_worker_id : null);
            if (targetWorkerId) {
              const flowConcurrency = normalizeFlowConcurrency(taskData.flowConcurrency ?? config.flowVideoConcurrency);
              this.dispatchAiVideoToWorker(targetWorkerId, task, taskData, flowConcurrency, false);
              continue;
            }
            if (executionTarget === 'local' || user?.role !== 'admin') continue;
          }
        } else {
          const userRow = db.prepare('SELECT role, bound_worker_id FROM users WHERE id = ?').get(task.user_id) as { role: string; bound_worker_id?: string } | undefined;
          const executionTarget = taskData.executionTarget;

          if (executionTarget === 'server') {
            if (userRow?.role !== 'admin') continue;
          } else if (executionTarget === 'local') {
            const targetWorkerId =
              (typeof taskData.targetWorkerId === 'string' && taskData.targetWorkerId && taskData.targetWorkerId !== 'local-server-id')
                ? taskData.targetWorkerId
                : (userRow?.bound_worker_id && userRow.bound_worker_id !== 'local-server-id' ? userRow.bound_worker_id : null);

            if (targetWorkerId) {
              const worker = db.prepare('SELECT * FROM workers WHERE id = ?').get(targetWorkerId) as any;
              if (worker && worker.status === 'idle') {
                const socket = this.getSocketByToken(worker.token);
                if (socket) {
                  const serverUrl = this.getServerUrl(socket);
                  const taskPayload = {
                    data: { ...taskData, systemConfig: { ...config, ...(typeof worker.config === 'string' ? JSON.parse(worker.config || '{}') : (worker.config || {})) } },
                    id: task.id,
                    userId: task.user_id,
                    serverUrl
                  };

                  db.prepare('UPDATE workers SET status = ? WHERE id = ?').run('running', worker.id);
                  db.prepare('UPDATE tasks SET status = ?, worker_id = ? WHERE id = ?').run('running', worker.id, task.id);
                  socket.emit('run_task', taskPayload);
                  console.log(`[Dispatcher] -> Dispatched LOCAL task ${task.id} to client ${worker.name}`);
                  dispatched = true;
                  runningImageCount++;
                }
              }
            }
            if (!dispatched) {
              dispatched = true;
              continue;
            }
          } else {
            const boundWorkerId = userRow ? userRow.bound_worker_id : null;

            if (boundWorkerId) {
              const worker = db.prepare('SELECT * FROM workers WHERE id = ?').get(boundWorkerId) as any;
              if (worker && worker.status === 'idle') {
                const socket = this.getSocketByToken(worker.token);
                if (socket) {
                  const serverUrl = this.getServerUrl(socket);
                  const taskPayload = {
                    data: { ...taskData, systemConfig: { ...config, ...(typeof worker.config === 'string' ? JSON.parse(worker.config || '{}') : (worker.config || {})) } },
                    id: task.id,
                    userId: task.user_id,
                    serverUrl
                  };

                  db.prepare('UPDATE workers SET status = ? WHERE id = ?').run('running', worker.id);
                  db.prepare('UPDATE tasks SET status = ?, worker_id = ? WHERE id = ?').run('running', worker.id, task.id);
                  socket.emit('run_task', taskPayload);
                  console.log(`[Dispatcher] -> Dispatched task ${task.id} to BOUND WORKER ${worker.name}`);
                  dispatched = true;
                  runningImageCount++;
                }
              }

              if (!dispatched) {
                dispatched = true;
                continue;
              }
            } else if (strategy === 'worker' || strategy === 'all') {
              const idleWorkers = db.prepare('SELECT * FROM workers WHERE status = ?').all('idle') as any[];
              const matchedWorker = idleWorkers.find(w => {
                try {
                  const caps = JSON.parse(w.capabilities);
                  return Array.isArray(caps) && caps.includes('gemini_image');
                } catch { return false; }
              });

              if (matchedWorker) {
                const socket = this.getSocketByToken(matchedWorker.token);
                if (socket) {
                  const serverUrl = this.getServerUrl(socket);
                  const taskPayload = {
                    data: { ...taskData, systemConfig: { ...config, ...(typeof matchedWorker.config === 'string' ? JSON.parse(matchedWorker.config || '{}') : (matchedWorker.config || {})) } },
                    id: task.id,
                    userId: task.user_id,
                    serverUrl
                  };

                  db.prepare('UPDATE workers SET status = ? WHERE id = ?').run('running', matchedWorker.id);
                  db.prepare('UPDATE tasks SET status = ?, worker_id = ? WHERE id = ?').run('running', matchedWorker.id, task.id);
                  socket.emit('run_task', taskPayload);
                  console.log(`[Dispatcher] -> Dispatched task ${task.id} to WORKER ${matchedWorker.name}`);
                  dispatched = true;
                  runningImageCount++;
                }
              }
            }
          }
        }

        // Fallback/Direct to local server
        const allowServerDispatch =
          task.type === 'video' ||
          taskData.executionTarget === 'server' ||
          (task.type === 'ai_video' && taskData.executionTarget !== 'local' && taskData.executionTarget !== 'pool') ||
          (!taskData.executionTarget && (strategy === 'server' || strategy === 'all'));

        if (!dispatched && allowServerDispatch) {
          if (task.type !== 'video' && task.type !== 'ai_video' && runningImageCount >= maxImage) {
            continue;
          }
          if (task.type === 'ai_video') {
            const serverFlowConcurrency = normalizeFlowConcurrency(taskData.flowConcurrency ?? config.flowVideoConcurrency);
            if (runningServerAiVideoCount >= serverFlowConcurrency) {
              continue;
            }
          }
          try {
            const reqUserId = task.user_id;
            const baseDirName = task.type === 'video' ? 'task_video' : (task.type === 'ai_video' ? 'task_ai_video' : 'task');
            const userTaskDir = task.type === 'ai_video'
              ? path.join(aiVideoTaskDir, String(reqUserId))
              : path.join(process.cwd(), baseDirName, String(reqUserId));

            if (!fs.existsSync(userTaskDir)) fs.mkdirSync(userTaskDir, { recursive: true });
            const filename = `${task.id}.json`;
            const payloadToWrite = task.type === 'ai_video'
              ? { ...taskData, selfHealConfig: this.getSelfHealConfig(), preferPoolFailover: false }
              : taskData;
            fs.writeFileSync(path.join(userTaskDir, filename), JSON.stringify(payloadToWrite, null, 2));
            if (task.type === 'ai_video') {
              markServerAiVideoDispatched(task.id);
            }

            db.prepare('UPDATE tasks SET status = ?, worker_id = NULL WHERE id = ?').run('running', task.id);
            console.log(`[Dispatcher] -> Dispatched task ${task.id} to LOCAL SERVER (${baseDirName}).`);
            dispatched = true;
            if (task.type === 'ai_video') {
              const serverFlowConcurrency = normalizeFlowConcurrency(taskData.flowConcurrency ?? config.flowVideoConcurrency);
              runningServerAiVideoCount++;
              aiVideoJobProgress.set(task.id, {
                completed: 0,
                total: this.countAiVideoLoops(taskData),
                status: 'running',
                message: `已进入服务器并发队列 (${runningServerAiVideoCount}/${serverFlowConcurrency})，正在启动...`
              });
              triggerAiVideoWatcherScan();
            } else if (task.type !== 'video') {
              runningImageCount++;
            }
          } catch (e: any) {
            console.error(`[Dispatcher] Failed to dispatch locally: ${e.message}`);
          }
        }
      }
    } catch (e) {
      console.error("[Dispatcher Loop Error]", e);
    } finally {
      this.isDispatching = false;
    }
  }

  public cancelTask(taskId: string) {
    try {
      const task = db.prepare('SELECT worker_id, type FROM tasks WHERE id = ?').get(taskId) as any;
      if (task && task.type === 'ai_video' && (!task.worker_id || task.worker_id === 'local-server-id')) {
        cancelledAiVideoJobs.add(taskId);
        clearServerAiVideoDispatched(taskId);
        console.log(`[Dispatcher] Added local server AI video task ${taskId} to cancel queue`);
        return;
      }
      if (!this.io) return;
      if (task && task.worker_id) {
        const socket = this.getSocketByWorkerId(task.worker_id);
        if (socket) {
          console.log(`[Dispatcher] Sending cancel_task for ${taskId} to worker ${task.worker_id}`);
          socket.emit('cancel_task', { jobId: taskId });
        }
      }
    } catch (e) {
      console.error(`[Dispatcher] Cancel Task Error for ${taskId}:`, e);
    }
  }
}

export const dispatcherService = new DispatcherService();
