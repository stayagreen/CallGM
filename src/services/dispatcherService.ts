import { Server } from "socket.io";
import db from "../db/db.js";
import path from "path";
import os from "os";
import fs from "fs";
import {
  aiVideoJobProgress,
  aiVideoTaskDir,
  getRunningServerAiVideoCount,
  MAX_FLOW_CONCURRENCY,
  normalizeFlowConcurrency,
  triggerAiVideoWatcherScan
} from "../../ai_video_automation.js";

export class DispatcherService {
  private io: Server | null = null;
  private connectedWorkers = new Map<string, string>(); // socket.id -> worker.token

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

  public attach(httpServer: any) {
    this.io = new Server(httpServer, {
      cors: { origin: "*" },
      maxHttpBufferSize: 1e8 // 100MB
    });

    this.io.on("connection", (socket) => {
      console.log(`[Dispatcher] New connection: ${socket.id}`);

      socket.on("register", (data: { token: string; flowVideo?: boolean; activeFlowJobId?: string; activeFlowJobIds?: string[]; flowConcurrency?: number }) => {
        const workerRow = db.prepare('SELECT * FROM workers WHERE token = ?').get(data.token) as any;
        if (!workerRow) {
          socket.emit("auth_error", "Invalid token");
          socket.disconnect();
          return;
        }

        socket.data.flowVideo = data.flowVideo === true;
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

        if (socket.data.flowVideo) {
          const runningFlowRows = db.prepare(`SELECT id FROM tasks WHERE type = 'ai_video' AND worker_id = ? AND status = 'running'`).all(workerRow.id) as { id: string }[];
          for (const row of runningFlowRows) {
            if (!flowJobIds.has(row.id)) {
              db.prepare(`UPDATE tasks SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
                .run('电脑客户端已重启，请重新提交任务。', row.id);
            }
          }
        }
        const otherRunning = db.prepare("SELECT COUNT(*) as count FROM tasks WHERE worker_id = ? AND status = 'running' AND type != 'ai_video'").get(workerRow.id) as { count: number } | undefined;
        const ip = socket.handshake.address;
        db.prepare('UPDATE workers SET status = ?, ip_address = ?, last_seen = CURRENT_TIMESTAMP WHERE id = ?')
          .run(flowJobIds.size > 0 || (otherRunning && otherRunning.count > 0) ? 'running' : 'idle', ip, workerRow.id);
        
        this.connectedWorkers.set(socket.id, data.token);
        socket.emit("registered", { 
          workerId: workerRow.id, 
          name: workerRow.name,
          workerConfig: workerRow.config
        });
        console.log(`[Dispatcher] Worker registered: ${workerRow.name} (${workerRow.id}), flowConcurrency=${socket.data.supportedFlowConcurrency}`);
      });

      socket.on("heartbeat", () => {
        const token = this.connectedWorkers.get(socket.id);
        if (token) {
          db.prepare('UPDATE workers SET last_seen = CURRENT_TIMESTAMP WHERE token = ?').run(token);
        }
      });

      socket.on("task_status", (data: { jobId: string, progress: any, status: string }) => {
        if (db.prepare("SELECT 1 FROM tasks WHERE id = ? AND type = 'ai_video'").get(data.jobId)) return;
        // Here we pipe updates to the global jobProgress which the UI reads
        // Need to import jobProgress dynamically to avoid circular dependencies if any
        import("../../automation.js").then(({ jobProgress }) => {
              if (data.status === 'completed' || data.status === 'error' || data.status === 'failed') {
                 // update db and remove from map
                 try {
                     const task = db.prepare('SELECT status, worker_id FROM tasks WHERE id = ?').get(data.jobId) as any;
                     
                     // If the task was manually paused, keep it paused in the DB
                     const finalStatus = (task && task.status === 'paused') ? 'paused' : data.status;

                     if (finalStatus !== 'completed') {
                         db.prepare('UPDATE tasks SET status = ?, status_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(finalStatus, data.progress.message || '', data.jobId);
                     } else {
                         // Update both status and task data if provided, ensuring t.downloadedFiles are preserved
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

                     // Reset worker status to idle if it has no other running tasks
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
        db.prepare(`UPDATE tasks SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'running' AND worker_id = (SELECT id FROM workers WHERE token = ?)`)
          .run('服务器未收到客户端的任务完成回执。', data.jobId, token);
        const workerRow = db.prepare('SELECT id FROM workers WHERE token = ?').get(token) as { id: string } | undefined;
        const otherRunning = workerRow
          ? (db.prepare("SELECT COUNT(*) as count FROM tasks WHERE worker_id = ? AND status = 'running' AND id != ?").get(workerRow.id, data.jobId) as { count: number } | undefined)
          : undefined;
        if (flowJobIds.size === 0 && (!otherRunning || otherRunning.count === 0)) {
          db.prepare("UPDATE workers SET status = 'idle' WHERE token = ?").run(token);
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
      });

      socket.on("xhs_publish_progress", (data: { noteId: number, status: string, progress: number, message: string, url?: string, errorMessage?: string }) => {
        import("../../xhs_automation.js").then(({ xhsProgressMap }) => {
            xhsProgressMap.set(data.noteId, {
                id: data.noteId,
                status: data.status as any,
                progress: data.progress,
                message: data.message
            });
            // Update SQLite DB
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
        const token = this.connectedWorkers.get(socket.id);
        if (token) {
          const flowJobIds = socket.data.flowJobIds as Set<string> | undefined;
          if (flowJobIds) {
            for (const jobId of flowJobIds) aiVideoJobProgress.delete(jobId);
          }
          db.prepare('UPDATE workers SET status = ? WHERE token = ?').run('offline', token);
          this.connectedWorkers.delete(socket.id);
          console.log(`[Dispatcher] Worker disconnected: ${token}`);
        }
      });
    });

    // A background loop trying to match jobs with available workers / servers
    setInterval(() => this.dispatchLoop(), 2000);
  }

  public poke() {
      // Eager dispatch
      this.dispatchLoop();
  }

  public sendCommandToWorker(token: string, action: string) {
      if (!this.io) return;
      let targetSid: string | null = null;
      for (const [sid, t] of this.connectedWorkers.entries()) {
          if (t === token) { targetSid = sid; break; }
      }
      if (targetSid) {
          console.log(`[Dispatcher] Sending admin command '${action}' to worker ${token}`);
          this.io.to(targetSid).emit('admin_command', { action });
      } else {
          console.log(`[Dispatcher] Worker ${token} is not connected. Command '${action}' ignored.`);
      }
  }

  public sendXhsPublishToWorker(token: string, payload: any) {
      if (!this.io) return false;
      let targetSid: string | null = null;
      for (const [sid, t] of this.connectedWorkers.entries()) {
          if (t === token) { targetSid = sid; break; }
      }
      if (targetSid) {
          console.log(`[Dispatcher] Sending xhs_publish to worker ${token}, noteId=${payload.noteId}`);
          this.io.to(targetSid).emit('run_xhs_publish', payload);
          return true;
      }
      return false;
  }

  public getWorkerSupportedFlowConcurrency(workerId: string): number | null {
      const worker = db.prepare("SELECT token, status FROM workers WHERE id = ? AND status != 'offline'").get(workerId) as { token: string; status: string } | undefined;
      if (!worker) return null;
      const socketId = [...this.connectedWorkers].find(([, token]) => token === worker.token)?.[0];
      const socket = socketId && this.io?.sockets.sockets.get(socketId);
      if (!socket) return null;
      return typeof socket.data.supportedFlowConcurrency === 'number' ? socket.data.supportedFlowConcurrency : 1;
  }

  private countAiVideoLoops(data: any): number {
      const list = Array.isArray(data) ? data : (Array.isArray(data?.tasks) ? data.tasks : []);
      const total = list.reduce((sum: number, item: any) => sum + Math.max(1, parseInt(String(item?.count)) || 1), 0);
      return Math.max(1, total);
  }

  private dispatchAiVideoToWorker(workerId: string, task: { id: string; user_id: number }, data: any, maxFlowConcurrency: number) {
      const worker = db.prepare("SELECT token, status FROM workers WHERE id = ? AND status != 'offline'").get(workerId) as { token: string; status: string } | undefined;
      if (!worker) return;
      const socketId = [...this.connectedWorkers].find(([, token]) => token === worker.token)?.[0];
      const socket = socketId && this.io?.sockets.sockets.get(socketId);
      if (!socket || !socket.data.flowVideo) return;

      const supportedConcurrency = typeof socket.data.supportedFlowConcurrency === 'number'
        ? socket.data.supportedFlowConcurrency
        : 1;
      const effectiveLimit = Math.max(1, Math.min(maxFlowConcurrency, supportedConcurrency));

      const flowJobIds: Set<string> = socket.data.flowJobIds instanceof Set
        ? socket.data.flowJobIds
        : (socket.data.flowJobIds = new Set<string>());
      if (flowJobIds.has(task.id) || flowJobIds.size >= effectiveLimit) return;

      db.transaction(() => {
        db.prepare("UPDATE tasks SET status = 'running', worker_id = ?, error = NULL WHERE id = ?").run(workerId, task.id);
        db.prepare("UPDATE workers SET status = 'running' WHERE id = ?").run(workerId);
      })();
      flowJobIds.add(task.id);
      aiVideoJobProgress.set(task.id, {
        completed: 0,
        total: this.countAiVideoLoops(data),
        status: 'running',
        message: `📡 已下发至本机客户端 (并发槽位 ${flowJobIds.size}/${effectiveLimit})，正在启动...`
      });
      console.log(`[Dispatcher] -> Dispatched AI VIDEO ${task.id} to worker ${workerId} (并发槽位 ${flowJobIds.size}/${effectiveLimit})`);
      socket.emit('run_ai_video_task', { id: task.id, userId: task.user_id, data, concurrency: effectiveLimit });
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
          // console.log(`[Dispatcher] Loaded config from DB: strategy=${config.dispatchStrategy}, concurrency=${config.globalConcurrency}`);
        } catch(e) {
          console.error("[Dispatcher] Failed to parse config from DB", e);
        }
      } else {
        const configPath = path.join(process.cwd(), 'data', 'config.json');
        if (fs.existsSync(configPath)) {
            try { 
              const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
              config = { ...config, ...fileConfig };
              // console.log(`[Dispatcher] Loaded config from File: strategy=${config.dispatchStrategy}`);
            } catch(e) {}
        }
      }

      // 2. Find pending tasks. Increase limit to allow scanning past blocked tasks.
      const pendingTasks = db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at ASC LIMIT 50').all('pending') as any[];
      if (pendingTasks.length > 0) {
          console.log(`[Dispatcher] Found ${pendingTasks.length} pending tasks to process.`);
      } else {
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
      
      console.log(`[Dispatcher] Current running: Image=${runningImageCount}/${maxImage}, ServerAiVideo=${runningServerAiVideoCount}`);

      for (const task of pendingTasks) {
         let dispatched = false;
         const taskData = JSON.parse(task.data);

         // Resolve Worker vs Server based on dispatchStrategy
         const strategy = config.dispatchStrategy || 'all';

         // CRITICAL: Video tasks ALWAYS go to server, regardless of worker availability
         // This simplifies the logic and reflects that workers don't have FFmpeg setups
         if (task.type === 'video') {
             console.log(`[Dispatcher] Task ${task.id} is VIDEO, forcing server dispatch.`);
         } else if (task.type === 'ai_video') {
             const user = db.prepare('SELECT role, bound_worker_id FROM users WHERE id = ?').get(task.user_id) as { role: string; bound_worker_id?: string } | undefined;
             const executionTarget = taskData.executionTarget;
             if (executionTarget === 'server') {
                 if (user?.role !== 'admin') continue;
                 console.log(`[Dispatcher] AI Video task ${task.id} explicitly set to SERVER by admin.`);
             } else {
                 const targetWorkerId =
                   (typeof taskData.targetWorkerId === 'string' && taskData.targetWorkerId && taskData.targetWorkerId !== 'local-server-id')
                     ? taskData.targetWorkerId
                     : (user?.bound_worker_id && user.bound_worker_id !== 'local-server-id' ? user.bound_worker_id : null);
                 if (targetWorkerId) {
                     const flowConcurrency = normalizeFlowConcurrency(taskData.flowConcurrency ?? config.flowVideoConcurrency);
                     this.dispatchAiVideoToWorker(targetWorkerId, task, taskData, flowConcurrency);
                     continue;
                 }
                 if (executionTarget === 'local' || user?.role !== 'admin') continue;
             }
         } else {
             const userRow = db.prepare('SELECT role, bound_worker_id FROM users WHERE id = ?').get(task.user_id) as { role: string; bound_worker_id?: string } | undefined;
             const executionTarget = taskData.executionTarget;

             if (executionTarget === 'server') {
                 if (userRow?.role !== 'admin') {
                     continue;
                 }
                 console.log(`[Dispatcher] Image task ${task.id} explicitly set to SERVER by admin.`);
             } else if (executionTarget === 'local') {
                 const targetWorkerId =
                   (typeof taskData.targetWorkerId === 'string' && taskData.targetWorkerId && taskData.targetWorkerId !== 'local-server-id')
                     ? taskData.targetWorkerId
                     : (userRow?.bound_worker_id && userRow.bound_worker_id !== 'local-server-id' ? userRow.bound_worker_id : null);

                 if (targetWorkerId) {
                     const worker = db.prepare('SELECT * FROM workers WHERE id = ?').get(targetWorkerId) as any;
                     if (worker && worker.status === 'idle') {
                         let targetSocketId: string | null = null;
                         for (const [sid, token] of this.connectedWorkers.entries()) {
                             if (token === worker.token) { targetSocketId = sid; break; }
                         }
                         if (targetSocketId) {
                             const socket = this.io!.sockets.sockets.get(targetSocketId);
                             const serverUrl = this.getServerUrl(socket);
                             const taskPayload = {
                                 data: { ...taskData, systemConfig: { ...config, ...(typeof worker.config === 'string' ? JSON.parse(worker.config || '{}') : (worker.config || {})) } },
                                 id: task.id,
                                 userId: task.user_id,
                                 serverUrl
                             };

                             db.prepare('UPDATE workers SET status = ? WHERE id = ?').run('running', worker.id);
                             db.prepare('UPDATE tasks SET status = ?, worker_id = ? WHERE id = ?').run('running', worker.id, task.id);
                             this.io!.to(targetSocketId).emit('run_task', taskPayload);
                             console.log(`[Dispatcher] -> Dispatched LOCAL task ${task.id} to client ${worker.name}`);
                             dispatched = true;
                             runningImageCount++;
                         }
                     }
                 }
                 // Never silently fall back to server when user requested local execution
                 if (!dispatched) {
                     dispatched = true;
                     continue;
                 }
             } else {
                 console.log(`[Dispatcher] Task ${task.id} (${task.type}) strategy: ${strategy}`);
                 const boundWorkerId = userRow ? userRow.bound_worker_id : null;

                 if (boundWorkerId) {
                     const worker = db.prepare('SELECT * FROM workers WHERE id = ?').get(boundWorkerId) as any;
                     if (worker && worker.status === 'idle') {
                         let targetSocketId: string | null = null;
                         for (const [sid, token] of this.connectedWorkers.entries()) {
                             if (token === worker.token) { targetSocketId = sid; break; }
                         }

                         if (targetSocketId) {
                             const socket = this.io!.sockets.sockets.get(targetSocketId);
                             const serverUrl = this.getServerUrl(socket);
                             const taskPayload = {
                                 data: { ...taskData, systemConfig: { ...config, ...(typeof worker.config === 'string' ? JSON.parse(worker.config || '{}') : (worker.config || {})) } },
                                 id: task.id, 
                                 userId: task.user_id,
                                 serverUrl: serverUrl
                             };

                             db.prepare('UPDATE workers SET status = ? WHERE id = ?').run('running', worker.id);
                             db.prepare('UPDATE tasks SET status = ?, worker_id = ? WHERE id = ?').run('running', worker.id, task.id);
                             this.io!.to(targetSocketId).emit('run_task', taskPayload);
                             console.log(`[Dispatcher] -> Dispatched task ${task.id} to BOUND WORKER ${worker.name}`);
                             dispatched = true;
                             runningImageCount++;
                         }
                     }
                     
                     if (!dispatched) {
                         console.log(`[Dispatcher] Task ${task.id} is bound to worker ${boundWorkerId} which is currently offline or busy. Holding in queue.`);
                         dispatched = true;
                         continue;
                     }
                 } else if (strategy === 'worker' || strategy === 'all') {
                    const idleWorkers = db.prepare('SELECT * FROM workers WHERE status = ?').all('idle') as any[];
                    const matchedWorker = idleWorkers.find(w => {
                        try {
                            const caps = JSON.parse(w.capabilities);
                            return Array.isArray(caps) && caps.includes('gemini_image');
                        } catch(e) { return false; }
                    });

                    if (matchedWorker) {
                        let targetSocketId: string | null = null;
                        for (const [sid, token] of this.connectedWorkers.entries()) {
                            if (token === matchedWorker.token) { targetSocketId = sid; break; }
                        }

                        if (targetSocketId) {
                            const socket = this.io!.sockets.sockets.get(targetSocketId);
                            const serverUrl = this.getServerUrl(socket);
                            console.log(`[Dispatcher] Found task ${task.id}, preparing payload with serverUrl: ${serverUrl}`);

                            const taskPayload = {
                                data: { ...taskData, systemConfig: { ...config, ...(typeof matchedWorker.config === 'string' ? JSON.parse(matchedWorker.config || '{}') : (matchedWorker.config || {})) } },
                                id: task.id, 
                                userId: task.user_id,
                                serverUrl: serverUrl
                            };

                            db.prepare('UPDATE workers SET status = ? WHERE id = ?').run('running', matchedWorker.id);
                            db.prepare('UPDATE tasks SET status = ?, worker_id = ? WHERE id = ?').run('running', matchedWorker.id, task.id);
                            this.io!.to(targetSocketId).emit('run_task', taskPayload);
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
           (task.type === 'ai_video' && taskData.executionTarget !== 'local') ||
           (!taskData.executionTarget && (strategy === 'server' || strategy === 'all'));

         if (!dispatched && allowServerDispatch) {
             if (task.type !== 'video' && task.type !== 'ai_video' && runningImageCount >= maxImage) {
                 continue; // Still respect image concurrency
             }
             if (task.type === 'ai_video') {
                 const serverFlowConcurrency = normalizeFlowConcurrency(taskData.flowConcurrency ?? config.flowVideoConcurrency);
                 if (runningServerAiVideoCount >= serverFlowConcurrency) {
                     continue; // Wait as pending until a server concurrency slot is free
                 }
             }
             // Dispatch locally
             try {
                const reqUserId = task.user_id;
                const baseDirName = task.type === 'video' ? 'task_video' : (task.type === 'ai_video' ? 'task_ai_video' : 'task');
                const userTaskDir = task.type === 'ai_video'
                  ? path.join(aiVideoTaskDir, String(reqUserId))
                  : path.join(process.cwd(), baseDirName, String(reqUserId));
                
                if (!fs.existsSync(userTaskDir)) fs.mkdirSync(userTaskDir, { recursive: true });
                const filename = `${task.id}.json`;
                fs.writeFileSync(path.join(userTaskDir, filename), JSON.stringify(taskData, null, 2));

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
                      message: `🚀 已进入服务器并发队列 (${runningServerAiVideoCount}/${serverFlowConcurrency})，正在启动...`
                    });
                    triggerAiVideoWatcherScan();
                } else if (task.type !== 'video') {
                    runningImageCount++;
                }
             } catch(e: any) {
                console.error(`[Dispatcher] Failed to dispatch locally: ${e.message}`);
             }
         }
      }

    } catch(e) {
       console.error("[Dispatcher Loop Error]", e);
    } finally {
       this.isDispatching = false;
    }
  }
  public cancelTask(taskId: string) {
      if (!this.io) return;
      try {
          const task = db.prepare('SELECT worker_id FROM tasks WHERE id = ?').get(taskId) as any;
          if (task && task.worker_id) {
              const worker = db.prepare('SELECT token FROM workers WHERE id = ?').get(task.worker_id) as any;
              if (worker) {
                  let targetSid: string | null = null;
                  for (const [sid, t] of this.connectedWorkers.entries()) {
                      if (t === worker.token) { targetSid = sid; break; }
                  }
                  if (targetSid) {
                      console.log(`[Dispatcher] Sending cancel_task for ${taskId} to worker ${task.worker_id}`);
                      this.io.to(targetSid).emit('cancel_task', { jobId: taskId });
                  }
              }
          }
      } catch (e) {
          console.error(`[Dispatcher] Cancel Task Error for ${taskId}:`, e);
      }
  }
}

export const dispatcherService = new DispatcherService();
