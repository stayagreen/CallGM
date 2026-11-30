import type { Express, Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import db from '../db/db.js';
import { getFlowDownloadResolution } from '../lib/flowVideoDownload.js';
import { generateVideoThumbnail } from '../../ai_video_automation.js';
import { dispatcherService } from './dispatcherService.js';
import type { FlowExecutionStage, FlowPoolErrorCategory } from '../lib/flowPoolErrorClassifier.js';

interface WorkerVideoTask {
  user_id: number;
  status: string;
  data: string;
  result_files: string;
  worker_id: string;
}

function assignedTask(req: Request, res: Response): WorkerVideoTask | undefined {
  const token = req.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
  const worker = token && db.prepare('SELECT id FROM workers WHERE token = ? AND id != ?').get(token, 'local-server-id') as { id: string } | undefined;
  if (!worker) {
    res.status(401).json({ error: 'Worker authentication required' });
    return;
  }

  const task = db.prepare(`SELECT user_id, status, data, result_files, worker_id FROM tasks
    WHERE id = ? AND type = 'ai_video' AND worker_id = ?`).get(req.params.jobId, worker.id) as WorkerVideoTask | undefined;
  if (!task) {
    res.status(404).json({ error: 'AI video task not assigned to this worker' });
    return;
  }
  return task;
}

export function registerAiVideoWorkerRoutes(
  app: Express,
  videoDir: string,
  thumbnailDir: string,
  imageDownloadDir?: string
) {
  const resolvedImageDir = path.resolve(imageDownloadDir || path.resolve(videoDir, '..'));
  const resolvedVideoDir = path.resolve(videoDir);

  app.post('/api/worker/ai-video-result/:jobId/:filename', async (req, res) => {
    const { jobId, filename } = req.params;
    const isVideoFile = /^flow_video_\d+_\d+\.(mp4|webm|mov)$/i.test(filename);
    const isImageFile = /^flow_image_\d+_\d+\.(png|jpe?g|webp)$/i.test(filename);
    if (!/^task_aivideo_\d+_\d+$/.test(jobId) || (!isVideoFile && !isImageFile)) {
      return res.status(400).json({ error: 'Invalid media result name' });
    }

    const task = assignedTask(req, res);
    if (!task) return;

    const resultFilename = `${jobId}_${filename}`;
    const relativePath = `${task.user_id}/${resultFilename}`;
    const baseRoot = isImageFile ? resolvedImageDir : resolvedVideoDir;
    const targetDir = path.resolve(baseRoot, String(task.user_id));
    const targetPath = path.resolve(targetDir, resultFilename);
    if (!targetPath.startsWith(baseRoot + path.sep)) {
      return res.status(400).json({ error: 'Invalid target path' });
    }

    if (JSON.parse(task.result_files || '[]').includes(relativePath) && fs.existsSync(targetPath)) {
      return res.json({ file: relativePath });
    }
    if (task.status !== 'running') return res.status(409).json({ error: 'Flow task is no longer running' });

    const length = Number(req.get('content-length'));
    if (!req.is('application/octet-stream') || !Number.isSafeInteger(length) || length <= 0) {
      return res.status(400).json({ error: 'A media stream with a content length is required' });
    }
    const maxBytes = isImageFile ? 100 * 1024 * 1024 : 500 * 1024 * 1024;
    if (length > maxBytes) return res.status(413).json({ error: 'Media exceeds size limit' });

    const temporaryPath = path.join(targetDir, `.${randomUUID()}.upload`);
    let moved = false;
    try {
      await fs.promises.mkdir(targetDir, { recursive: true });
      await pipeline(req, fs.createWriteStream(temporaryPath, { flags: 'wx' }));
      if ((await fs.promises.stat(temporaryPath)).size !== length) {
        return res.status(400).json({ error: 'Incomplete media stream' });
      }

      const current = assignedTask(req, res);
      if (!current) return;
      const files: string[] = JSON.parse(current.result_files || '[]');
      if (files.includes(relativePath) && fs.existsSync(targetPath)) return res.json({ file: relativePath });
      if (current.status !== 'running') return res.status(409).json({ error: 'Flow task is no longer running' });

      const rawTaskIndex = req.query?.taskIndex;
      const parsedTaskIndex =
        typeof rawTaskIndex === 'string' && /^\d+$/.test(rawTaskIndex) ? Number(rawTaskIndex) : -1;

      fs.renameSync(temporaryPath, targetPath);
      moved = true;
      db.transaction(() => {
        db.prepare(`INSERT OR IGNORE INTO assets (user_id, job_id, type, file_path)
          VALUES (?, ?, ?, ?)`).run(task.user_id, jobId, isImageFile ? 'image' : 'video', relativePath);
        if (!files.includes(relativePath)) files.push(relativePath);

        let updatedDataStr = current.data;
        try {
          const parsedData = JSON.parse(current.data || '{}');
          const subtaskList = Array.isArray(parsedData)
            ? parsedData
            : Array.isArray(parsedData?.tasks)
              ? parsedData.tasks
              : null;
          if (subtaskList && subtaskList.length > 0) {
            let targetIdx = parsedTaskIndex >= 0 && parsedTaskIndex < subtaskList.length ? parsedTaskIndex : -1;
            if (targetIdx < 0) {
              targetIdx = subtaskList.findIndex((item: any) => {
                const expected = Math.max(1, parseInt(String(item?.count)) || 1);
                const existing = Array.isArray(item?.downloadedFiles) ? item.downloadedFiles.length : 0;
                return existing < expected;
              });
              if (targetIdx < 0) targetIdx = 0;
            }
            const targetSubtask = subtaskList[targetIdx];
            if (targetSubtask && typeof targetSubtask === 'object') {
              const prevList: string[] = Array.isArray(targetSubtask.downloadedFiles)
                ? targetSubtask.downloadedFiles.filter((f: any) => typeof f === 'string' && f.trim().length > 0)
                : [];
              if (!prevList.includes(relativePath)) {
                prevList.push(relativePath);
              }
              targetSubtask.downloadedFiles = prevList;
              const expected = Math.max(1, parseInt(String(targetSubtask.count)) || 1);
              if (prevList.length >= expected) {
                targetSubtask.status = 'completed';
              }
              updatedDataStr = JSON.stringify(parsedData);
            }
          }
        } catch (syncErr) {
          console.warn('[FlowAI] 同步子任务 downloadedFiles 警告:', syncErr);
        }

        db.prepare('UPDATE tasks SET result_files = ?, data = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(JSON.stringify(files), updatedDataStr, jobId);
      })();

      if (!isImageFile) {
        const thumbnailPath = path.join(thumbnailDir, relativePath.replace(/\.[^.]+$/, '.jpg'));
        void generateVideoThumbnail(targetPath, thumbnailPath).catch(console.error);
      }
      return res.json({ file: relativePath });
    } catch (error) {
      if (moved) await fs.promises.rm(targetPath, { force: true }).catch(console.error);
      console.error('[FlowAI] Worker media upload failed:', error);
      if (!res.destroyed) return res.status(500).json({ error: 'Unable to save media' });
    } finally {
      await fs.promises.rm(temporaryPath, { force: true }).catch(console.error);
    }
  });

  app.post('/api/worker/ai-video-finish/:jobId', (req, res) => {
    const task = assignedTask(req, res);
    if (!task) return;
    if (task.status !== 'running') return res.json({ status: task.status });

    const data = JSON.parse(task.data);
    const originalTasks = Array.isArray(data) ? data : (data.tasks || []);
    const files: string[] = JSON.parse(task.result_files || '[]');
    const reportedTasks = Array.isArray(req.body?.tasks) ? req.body.tasks : [];
    const tasks = originalTasks.map((original: { mediaType?: string; downloadResolution?: unknown; downloadedFiles?: string[]; count?: number }, index: number) => {
      const report = reportedTasks[index];
      const previousFiles = Array.isArray(original.downloadedFiles)
        ? original.downloadedFiles.filter((file: string) => files.includes(file))
        : [];
      const newlyReported = Array.isArray(report?.downloadedFiles)
        ? report.downloadedFiles.filter((file: string) => files.includes(file))
        : [];
      const mergedFiles = Array.from(new Set([...previousFiles, ...newlyReported]));
      const expected = Math.max(1, parseInt(String(original.count)) || 1);
      const isImageSubtask = original.mediaType === 'image';
      const isSubtaskDone =
        (mergedFiles.length >= expected && (report?.status === 'completed' || previousFiles.length >= expected)) ||
        (isImageSubtask && mergedFiles.length >= 1 && report?.status === 'completed');
      return {
        ...original,
        ...(isImageSubtask ? {} : { downloadResolution: getFlowDownloadResolution(original.downloadResolution) }),
        downloadedFiles: mergedFiles,
        status: isSubtaskDone ? 'completed' : 'failed'
      };
    });
    const status = files.length && tasks.length && tasks.every((item: { status: string }) => item.status === 'completed')
      ? 'completed' : 'failed';
    const requested = originalTasks.reduce((total: number, item: { count?: number }) =>
      total + Math.max(1, parseInt(String(item.count)) || 1), 0);
    const progress = status === 'completed' ? 100 : requested ? Math.min(99, Math.round(files.length / requested * 100)) : 0;
    const error = typeof req.body?.message === 'string' ? req.body.message.slice(0, 500) : '';
    const validCategories = new Set<FlowPoolErrorCategory>(['AUTH_REQUIRED', 'OUT_OF_CREDITS', 'RATE_LIMITED', 'POLICY_BLOCKED', 'TRANSIENT']);
    const explicitCategory: FlowPoolErrorCategory | undefined = validCategories.has(req.body?.errorCategory)
      ? req.body.errorCategory
      : undefined;
    const validStages = new Set<FlowExecutionStage>(['pre_submit', 'generating', 'downloading']);
    const lastErrorStage: FlowExecutionStage | undefined = validStages.has(req.body?.lastErrorStage)
      ? req.body.lastErrorStage
      : undefined;

    const updatedDataPayload = Array.isArray(data) ? tasks : { ...data, tasks };

    if (status === 'failed') {
      // 子任务级精准故障转移：即使本批已有部分成品成功，也保留已完成子任务并仅将未完成子任务切换到健康节点补跑
      const outcome = dispatcherService.handleAiVideoTaskOutcome(
        req.params.jobId,
        task.worker_id,
        'failed',
        error,
        explicitCategory,
        {
          lastErrorStage,
          updatedTaskData: updatedDataPayload,
          resultFiles: files
        }
      );
      if (outcome.requeuedToPool) {
        return res.json({ status: 'pending', requeued: true });
      }
    } else {
      dispatcherService.handleAiVideoTaskOutcome(req.params.jobId, task.worker_id, 'completed');
    }

    db.prepare(`UPDATE tasks SET status = ?, progress = ?, data = ?, error = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'running'`).run(status, progress, JSON.stringify(updatedDataPayload), error, req.params.jobId);
    return res.json({ status });
  });
}
