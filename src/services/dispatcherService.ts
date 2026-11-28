import { Server } from "socket.io";
import db from "../db/db.js";
import path from "path";
import os from "os";
import fs from "fs";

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

      socket.on("register", (data: { token: string }) => {
        const workerRow = db.prepare('SELECT * FROM workers WHERE token = ?').get(data.token) as any;
        if (!workerRow) {
          socket.emit("auth_error", "Invalid token");
          socket.disconnect();
          return;
        }

        const ip = socket.handshake.address;
        db.prepare('UPDATE workers SET status = ?, ip_address = ?, last_seen = CURRENT_TIMESTAMP WHERE id = ?').run('idle', ip, workerRow.id);
        
        this.connectedWorkers.set(socket.id, data.token);
        socket.emit("registered", { 
          workerId: workerRow.id, 
          name: workerRow.name,
          workerConfig: workerRow.config
        });
        console.log(`[Dispatcher] Worker registered: ${workerRow.name} (${workerRow.id})`);
      });

      socket.on("heartbeat", () => {
        const token = this.connectedWorkers.get(socket.id);
        if (token) {
          db.prepare('UPDATE workers SET last_seen = CURRENT_TIMESTAMP WHERE token = ?').run(token);
        }
      });

      socket.on("task_status", (data: { jobId: string, progress: any, status: string }) => {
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

  /**
   * 预留接口：将 AI 视频 (Google Flow) 任务分发至远程 Worker 节点执行
   * 当前按设计预留接口暂不启用，默认返回 false 回退由本地 Server 节点执行
   */
  public dispatchAiVideoToWorker(_task: any, _taskData: any, _config: any): boolean {
      // TODO: 后续启用远程 Worker 分发时，在此处匹配具备 'flow_video' 能力的在线 Worker 并通过 Socket.IO emit('run_ai_video_task', taskPayload)
      return false;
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
          if (c.type !== 'video') runningImageCount = c.count;
      });

      const maxImage = config.globalConcurrency || 10;
      
      console.log(`[Dispatcher] Current running: Image=${runningImageCount}/${maxImage}`);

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
             // AI Video (Google Flow): 先尝试调用预留的远程 Worker 分发接口，默认回退至本地 Server 执行
             dispatched = this.dispatchAiVideoToWorker(task, taskData, config);
             if (!dispatched) {
                 console.log(`[Dispatcher] Task ${task.id} is AI_VIDEO, using local server dispatch (worker dispatch reserved).`);
             }
         } else {
             console.log(`[Dispatcher] Task ${task.id} (${task.type}) strategy: ${strategy}`);
             
             // Resolve bound worker first
             const userRow = db.prepare('SELECT bound_worker_id FROM users WHERE id = ?').get(task.user_id) as any;
             const boundWorkerId = userRow ? userRow.bound_worker_id : null;

             if (boundWorkerId) {
                 const worker = db.prepare('SELECT * FROM workers WHERE id = ?').get(boundWorkerId) as any;
                 if (worker && worker.status === 'idle') {
                     // Find socket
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
                 
                 // If bound but worker is currently offline or busy, hold the task in queue
                 if (!dispatched) {
                     console.log(`[Dispatcher] Task ${task.id} is bound to worker ${boundWorkerId} which is currently offline or busy. Holding in queue.`);
                     dispatched = true; // Mark as handled to prevent local server fallback
                     continue; // Skip next fallback handling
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
                    // Find socket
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

         // Fallback/Direct to local server
         if (!dispatched && (task.type === 'video' || task.type === 'ai_video' || strategy === 'server' || strategy === 'all')) {
             if (task.type !== 'video' && task.type !== 'ai_video' && runningImageCount >= maxImage) {
                 continue; // Still respect image concurrency
             }
             // Dispatch locally
             try {
                const reqUserId = task.user_id;
                const baseDirName = task.type === 'video' ? 'task_video' : (task.type === 'ai_video' ? 'task_ai_video' : 'task');
                const userTaskDir = path.join(process.cwd(), baseDirName, String(reqUserId));
                
                if (!fs.existsSync(userTaskDir)) fs.mkdirSync(userTaskDir, { recursive: true });
                const filename = `${task.id}.json`;
                fs.writeFileSync(path.join(userTaskDir, filename), JSON.stringify(taskData, null, 2));

                db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('running', task.id);
                console.log(`[Dispatcher] -> Dispatched task ${task.id} to LOCAL SERVER (${baseDirName}).`);
                dispatched = true;
                if (task.type !== 'video' && task.type !== 'ai_video') runningImageCount++;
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
