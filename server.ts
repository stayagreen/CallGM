process.env.TZ = 'Asia/Shanghai';
import express from "express";
import { GoogleGenAI, Type } from "@google/genai";
import { createServer as createViteServer } from "vite";
import path from "path";
import fs from "fs";
import { exec, execFile } from "child_process";
import { fileURLToPath } from "url";
import os from "os";
import crypto from "crypto";
import sharp from "sharp";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import session from "express-session";
import { checkAccess, getUserStoragePath } from "./src/lib/auth-security.js";
import {
  getFlowDownloadResolution,
  getFlowImageAspectRatio,
  getFlowImageDownloadResolution,
  getFlowImageThinkingLevel,
  normalizeFlowImageOutputCount,
} from "./src/lib/flowVideoDownload.js";
import { normalizeSelfHealConfig, sanitizePoolGroup } from "./src/lib/flowPoolErrorClassifier.js";
import { buildWorkerOtaBundle, syncWorkerDist } from "./src/lib/workerDistSync.js";
import bcrypt from "bcryptjs";
import db from "./src/db/db.js";
import { proxyService } from "./src/services/proxyService.js";
import { dispatcherService } from "./src/services/dispatcherService.js";
import { registerAiVideoWorkerRoutes } from "./src/services/aiVideoWorkerRoutes.js";
import { downloadAndSetupRealESRGAN } from "./src/services/realesrganSetup.js";
import { createServer } from "http";

declare module 'express-session' {
  interface SessionData {
    user: { 
      id: number; 
      username: string; 
      role: string;
      xhs_homepage_url?: string;
      bound_worker_id?: string;
      pool_group?: string;
    };
  }
}

import { startAutomationWatcher, jobProgress, handleBrowserDebug, processingImages, cancelledJobs, ensureBrowserLaunched } from "./automation.js";
import { videoJobProgress, cancelledVideoJobs, startVideoAutomationWatcher, generateXhsCopyBackground } from "./video_automation.js";
import { executeXhsPublish, startXhsAutomationWatcher, xhsProgressMap } from "./xhs_automation.js";
import { startAiVideoAutomationWatcher, aiVideoJobProgress, cancelledAiVideoJobs, clearServerAiVideoDispatched, aiVideoTaskDir, aiVideoHistoryDir, normalizeFlowConcurrency } from "./ai_video_automation.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localFfmpegDir = path.join(__dirname, "node_modules", "@ffmpeg-installer", "win32-x64");
if (fs.existsSync(localFfmpegDir) && !(process.env.PATH || "").includes(localFfmpegDir)) {
  process.env.PATH = `${localFfmpegDir}${path.delimiter}${process.env.PATH || ""}`;
}

import AdmZip from "adm-zip";
import { ZipArchive } from "archiver";

async function startServer() {
  try {
    const syncInfo = syncWorkerDist(__dirname);
    console.log(`[WorkerDist] 客户端程序包已同步 (版本: ${syncInfo.version}${syncInfo.changed ? ', 已更新' : ''})`);
  } catch (syncErr: any) {
    console.warn(`[WorkerDist] 自动同步客户端程序包警告: ${syncErr?.message || syncErr}`);
  }
  const app = express();
  // AI Studio sets DISABLE_HMR=true. When running locally outside AI Studio, default to 4000.
  const PORT = process.env.DISABLE_HMR === 'true' ? 3000 : 4000;

  app.use(express.json({ limit: "500mb" }));
  
  // Session configuration
  app.use(session({
    secret: 'secure-random-key-change-this',
    resave: false,
    saveUninitialized: false,
    cookie: { 
      secure: false,
      maxAge: 24 * 60 * 60 * 1000 // Default 1 day
    } 
  }));

  // Auth Middleware
  const requireAuth = (req: any, res: any, next: any) => {
    if (req.session.user) {
      next();
    } else {
      res.status(401).json({ error: 'Unauthorized' });
    }
  };

  const requireAdmin = (req: any, res: any, next: any) => {
    if (req.session.user && req.session.user.role === 'admin') {
      next();
    } else {
      res.status(403).json({ error: 'Forbidden' });
    }
  };

  // Auth routes
  app.get('/api/me', (req: any, res) => {
    if (req.session.user) {
      const user = db.prepare('SELECT xhs_homepage_url, bound_worker_id, pool_group FROM users WHERE id = ?').get(req.session.user.id) as any;
      const xhs_homepage_url = user ? (user.xhs_homepage_url || '') : '';
      const bound_worker_id = user ? (user.bound_worker_id || '') : '';
      const pool_group = sanitizePoolGroup(user?.pool_group, true);
      res.json({
        user: { ...req.session.user, xhs_homepage_url, bound_worker_id, pool_group }
      });
    } else {
      res.json({ user: null });
    }
  });

  app.post('/api/user/profile', requireAuth, (req: any, res) => {
    const { xhsHomepageUrl, boundWorkerId } = req.body;
    const userId = req.session.user.id;
    const userRole = req.session.user.role;
    try {
      if (userRole !== 'admin') {
        const currentUser = db.prepare('SELECT bound_worker_id FROM users WHERE id = ?').get(userId) as any;
        const currentBoundId = currentUser ? (currentUser.bound_worker_id || '') : '';

        // Only enforce strict validation if the user is changing their bound worker
        if (boundWorkerId !== currentBoundId) {
          if (!boundWorkerId) {
            return res.status(400).json({ error: '普通用户必须绑定一台在线的本地设备，不能取消绑定或设置为不绑定！' });
          }
          if (boundWorkerId === 'local-server-id') {
            return res.status(400).json({ error: '普通用户不能绑定内置的服务器本地(Local Server)节点，必须绑定您当前在线的本地电脑或虚拟机！' });
          }
          const worker = db.prepare('SELECT status FROM workers WHERE id = ?').get(boundWorkerId) as any;
          if (!worker) {
            return res.status(400).json({ error: '所选择的设备不存在，请刷新重试。' });
          }
          if (worker.status === 'offline') {
            return res.status(400).json({ error: '普通用户只能绑定当前在线的设备，该设备目前处于离线状态。' });
          }
        }
      }

      db.prepare('UPDATE users SET xhs_homepage_url = ?, bound_worker_id = ? WHERE id = ?').run(xhsHomepageUrl || '', boundWorkerId || '', userId);
      if (req.session.user) {
        req.session.user.xhs_homepage_url = xhsHomepageUrl || '';
        req.session.user.bound_worker_id = boundWorkerId || '';
        req.session.save();
      }
      res.json({ success: true, xhsHomepageUrl, boundWorkerId });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/login', async (req, res) => {
    const { username, password, remember } = req.body;
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username) as any;
    if (user && await bcrypt.compare(password, user.password)) {
      req.session.user = { 
        id: user.id, 
        username: user.username, 
        role: user.role,
        xhs_homepage_url: user.xhs_homepage_url || '',
        bound_worker_id: user.bound_worker_id || '',
        pool_group: sanitizePoolGroup(user.pool_group, true)
      };
      
      if (remember) {
        // Session lasts 30 days if remembered
        req.session.cookie.maxAge = 30 * 24 * 60 * 60 * 1000;
      } else {
        // Session lasts only until browser closes
        req.session.cookie.maxAge = undefined;
      }
      
      res.json({ message: 'Logged in', user: req.session.user });
    } else {
      res.status(401).json({ error: 'Invalid credentials' });
    }
  });

  // User Management Routes (Admin Only)
  app.get('/api/admin/users', requireAdmin, (req, res) => {
    const users = db.prepare("SELECT id, username, role, COALESCE(pool_group, 'default') as pool_group FROM users").all();
    res.json(users);
  });

  app.post('/api/admin/users', requireAdmin, async (req, res) => {
    const { username, password, role, pool_group } = req.body;
    if (!username || !password || !role) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const safePoolGroup = sanitizePoolGroup(pool_group, true);
    const hashedPassword = await bcrypt.hash(password, 10);
    try {
      db.prepare('INSERT INTO users (username, password, role, pool_group) VALUES (?, ?, ?, ?)').run(username, hashedPassword, role, safePoolGroup);
      res.json({ message: 'User created' });
    } catch (e) {
      res.status(400).json({ error: 'User already exists' });
    }
  });

  app.put('/api/admin/users/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { username, password, role, pool_group } = req.body;
    const safePoolGroup = sanitizePoolGroup(pool_group, true);
    try {
      if (password) {
        const hashedPassword = await bcrypt.hash(password, 10);
        db.prepare('UPDATE users SET username = ?, password = ?, role = ?, pool_group = ? WHERE id = ?').run(username, hashedPassword, role, safePoolGroup, id);
      } else {
        db.prepare('UPDATE users SET username = ?, role = ?, pool_group = ? WHERE id = ?').run(username, role, safePoolGroup, id);
      }
      res.json({ message: 'User updated' });
    } catch (e) {
      res.status(400).json({ error: 'Update failed' });
    }
  });

  app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
    const { id } = req.params;
    if (parseInt(id) === req.session.user?.id) {
      return res.status(400).json({ error: 'Cannot delete current user' });
    }
    try {
      db.prepare('DELETE FROM prompt_templates WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      res.json({ message: 'User deleted' });
    } catch (e) {
      res.status(400).json({ error: 'Delete failed' });
    }
  });

  app.post('/api/logout', (req, res) => {
    req.session.destroy(() => {
      res.json({ message: 'Logged out' });
    });
  });

  // Proxy Admin Routes
  app.get('/api/admin/proxy/status', requireAdmin, (req, res) => {
    res.json(proxyService.getStatus());
  });

  app.post('/api/admin/proxy/config', requireAdmin, async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Missing fields' });
    await proxyService.updateConfig(username, password);
    res.json({ message: 'Proxy config updated' });
  });

  // Worker Management Routes (Admin Only)
  app.get('/api/workers', requireAuth, (req: any, res) => {
    try {
      // Return ALL workers for all authenticated users so they are visible in personal settings
      const workers = db.prepare('SELECT id, name, status, last_seen, concurrency, capabilities FROM workers').all();
      res.json(workers);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Zero-config auto-pair for logged-in browser + local client handshake
  app.post('/api/worker/auto-pair', requireAuth, (req: any, res) => {
    const user = req.session.user;
    const rawMachineId = typeof req.body?.machineId === 'string' ? req.body.machineId.trim() : '';
    const rawHostname = typeof req.body?.hostname === 'string' ? req.body.hostname.trim() : '';

    if (!/^[a-zA-Z0-9_-]{6,128}$/.test(rawMachineId)) {
      return res.status(400).json({ error: '无效的本机设备标识' });
    }

    const safeHostname = (rawHostname.replace(/[^\w\u4e00-\u9fa5.-]/g, '').slice(0, 48)) || `${user.username}-PC`;
    const workerId = 'auto_' + crypto.createHash('sha256').update(rawMachineId).digest('hex').slice(0, 16);
    const workerName = `${safeHostname} (${user.username})`;

    try {
      const existing = db.prepare('SELECT id, name, token FROM workers WHERE id = ?').get(workerId) as any;
      let workerToken: string;

      if (existing) {
        workerToken = existing.token;
        db.prepare('UPDATE workers SET name = ?, capabilities = ? WHERE id = ?').run(
          workerName,
          JSON.stringify(['gemini_image', 'flow_video']),
          workerId
        );
      } else {
        workerToken = 'wk-' + crypto.randomBytes(24).toString('hex');
        db.prepare('INSERT INTO workers (id, name, token, concurrency, capabilities, config, status, worker_mode, pool_group) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          workerId,
          workerName,
          workerToken,
          1,
          JSON.stringify(['gemini_image', 'flow_video']),
          JSON.stringify({}),
          'offline',
          'personal',
          'default'
        );
      }

      db.prepare('UPDATE users SET bound_worker_id = ? WHERE id = ?').run(workerId, user.id);
      if (req.session.user) {
        req.session.user.bound_worker_id = workerId;
        req.session.save();
      }

      res.json({
        workerId,
        workerName,
        workerToken
      });
    } catch (e: any) {
      console.error('[AutoPair] Failed to auto-pair local client:', e);
      res.status(500).json({ error: '自动绑定本机客户端失败' });
    }
  });

  app.get('/api/admin/workers', requireAdmin, (req, res) => {
    try {
      const workers = db.prepare('SELECT * FROM workers').all();
      res.json(workers);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/admin/workers', requireAdmin, (req, res) => {
    const { name, concurrency, capabilities, config } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    
    // Generate UUID and Token using random
    const id = Math.random().toString(36).substring(2, 10) + Date.now().toString(36);
    const token = 'wk-' + Math.random().toString(36).substring(2, 12) + Math.random().toString(36).substring(2, 12);
    
    try {
      db.prepare('INSERT INTO workers (id, name, token, concurrency, capabilities, config) VALUES (?, ?, ?, ?, ?, ?)').run(
        id, name, token, concurrency || 1, JSON.stringify(capabilities || ['gemini_image']), JSON.stringify(config || {})
      );
      res.json({ message: 'Worker created', worker: { id, name, token } });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.put('/api/admin/workers/:id', requireAdmin, (req, res) => {
    const { name, concurrency, capabilities, config } = req.body;
    
    // Protect built-in nodes
    if (req.params.id === 'local-server-id') {
        return res.status(403).json({ error: 'System nodes cannot be modified via API' });
    }

    try {
      db.prepare('UPDATE workers SET name = ?, concurrency = ?, capabilities = ?, config = ? WHERE id = ?').run(
        name, concurrency, JSON.stringify(capabilities || []), JSON.stringify(config || {}), req.params.id
      );
      res.json({ message: 'Worker updated' });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete('/api/admin/workers/:id', requireAdmin, (req, res) => {
    // Protect built-in nodes
    if (req.params.id === 'local-server-id') {
        return res.status(403).json({ error: 'System nodes cannot be deleted' });
    }
    
    try {
      db.prepare('DELETE FROM workers WHERE id = ?').run(req.params.id);
      res.json({ message: 'Worker deleted' });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/admin/workers/:id/command', requireAdmin, (req, res) => {
    const { action } = req.body;
    try {
      const workerRow = db.prepare('SELECT token FROM workers WHERE id = ?').get(req.params.id) as any;
      if (!workerRow) return res.status(404).json({ error: 'Worker not found' });
      
      // Tell dispatcher to send command
      dispatcherService.sendCommandToWorker(workerRow.token, action);
      res.json({ message: 'Command sent' });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Fleet update: send 'update' command to all registered workers
  app.post('/api/admin/workers-fleet/update', requireAdmin, (req, res) => {
    try {
      const workers = db.prepare('SELECT token FROM workers').all() as any[];
      let count = 0;
      for (const w of workers) {
        if (w.token === 'server-local-token') continue; // Skip local server
        dispatcherService.sendCommandToWorker(w.token, 'update');
        count++;
      }
      res.json({ message: `Update command sent to ${count} workers` });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // ========= VM Account Pool Routes (Phase 1 + Phase 2) =========
  app.get('/api/pool/summary', requireAuth, (req: any, res) => {
    try {
      const user = req.session.user;
      const isAdmin = user.role === 'admin';
      const userRow = db.prepare('SELECT pool_group FROM users WHERE id = ?').get(user.id) as { pool_group?: string } | undefined;
      const requestedGroup = isAdmin && typeof req.query.poolGroup === 'string' && req.query.poolGroup.trim()
        ? sanitizePoolGroup(req.query.poolGroup, true)
        : sanitizePoolGroup(userRow?.pool_group || 'default', true);
      const summary = dispatcherService.getPoolSummary(requestedGroup, isAdmin);
      res.json(summary);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get('/api/admin/pool/nodes', requireAdmin, (req: any, res) => {
    try {
      const nodes = dispatcherService.getAdminPoolNodes();
      const summary = dispatcherService.getPoolSummary('all', true);
      res.json({ summary, nodes });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/admin/pool/nodes', requireAdmin, (req: any, res) => {
    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 64) : '';
    if (!rawName) return res.status(400).json({ error: '节点名称不能为空' });

    const flowConcurrency = normalizeFlowConcurrency(req.body?.flowConcurrency ?? 2);
    const poolGroup = sanitizePoolGroup(req.body?.poolGroup, false);
    const workerMode = req.body?.workerMode === 'personal' ? 'personal' : 'pool';
    const lowCreditThreshold = Number.isFinite(Number(req.body?.lowCreditThreshold))
      ? Math.max(0, Math.min(100000, Math.floor(Number(req.body.lowCreditThreshold))))
      : 20;
    const googleEmail = typeof req.body?.googleEmail === 'string' && req.body.googleEmail.trim()
      ? req.body.googleEmail.trim().slice(0, 120)
      : null;

    const id = 'vm_' + crypto.randomBytes(6).toString('hex');
    const token = 'wk-' + crypto.randomBytes(20).toString('hex');

    try {
      db.prepare(`
        INSERT INTO workers (
          id, name, token, concurrency, capabilities, config, status,
          worker_mode, pool_group, pool_state, is_disabled, flow_concurrency,
          low_credit_threshold, google_email
        ) VALUES (?, ?, ?, ?, ?, ?, 'offline', ?, ?, 'offline', 0, ?, ?, ?)
      `).run(
        id,
        rawName,
        token,
        flowConcurrency,
        JSON.stringify(['gemini_image', 'flow_video']),
        JSON.stringify({}),
        workerMode,
        poolGroup,
        flowConcurrency,
        lowCreditThreshold,
        googleEmail
      );
      res.json({
        message: 'Pool node created',
        node: { id, name: rawName, token, pool_group: poolGroup, flow_concurrency: flowConcurrency, worker_mode: workerMode }
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.patch('/api/admin/pool/nodes/:id', requireAdmin, (req: any, res) => {
    const { id } = req.params;
    const existing = db.prepare('SELECT * FROM workers WHERE id = ?').get(id) as any;
    if (!existing) return res.status(404).json({ error: '节点不存在' });

    const nextName = typeof req.body?.name === 'string' && req.body.name.trim()
      ? req.body.name.trim().slice(0, 64)
      : existing.name;
    const nextDisabled = typeof req.body?.is_disabled === 'boolean'
      ? (req.body.is_disabled ? 1 : 0)
      : (typeof req.body?.is_disabled === 'number' ? (req.body.is_disabled ? 1 : 0) : Number(existing.is_disabled || 0));
    const nextConcurrency = req.body?.flow_concurrency !== undefined
      ? normalizeFlowConcurrency(req.body.flow_concurrency)
      : normalizeFlowConcurrency(existing.flow_concurrency ?? 2);
    const nextGroup = req.body?.pool_group !== undefined
      ? sanitizePoolGroup(req.body.pool_group, false)
      : sanitizePoolGroup(existing.pool_group, false);
    const nextMode = req.body?.worker_mode === 'personal' || req.body?.worker_mode === 'pool'
      ? req.body.worker_mode
      : (existing.worker_mode === 'personal' ? 'personal' : 'pool');
    const nextThreshold = req.body?.low_credit_threshold !== undefined && Number.isFinite(Number(req.body.low_credit_threshold))
      ? Math.max(0, Math.min(100000, Math.floor(Number(req.body.low_credit_threshold))))
      : (Number.isFinite(Number(existing.low_credit_threshold)) ? Number(existing.low_credit_threshold) : 20);
    const nextEmail = typeof req.body?.google_email === 'string'
      ? (req.body.google_email.trim().slice(0, 120) || null)
      : existing.google_email;
    const resetAlert = req.body?.resetAlert === true;

    try {
      if (resetAlert) {
        db.prepare(`
          UPDATE workers
          SET name = ?, is_disabled = ?, flow_concurrency = ?, pool_group = ?, worker_mode = ?,
              low_credit_threshold = ?, google_email = ?,
              pool_state = CASE WHEN status = 'offline' THEN 'offline' WHEN ? = 1 THEN 'disabled' ELSE 'online' END,
              cooling_until = NULL, last_error = NULL
          WHERE id = ?
        `).run(nextName, nextDisabled, nextConcurrency, nextGroup, nextMode, nextThreshold, nextEmail, nextDisabled, id);
      } else {
        db.prepare(`
          UPDATE workers
          SET name = ?, is_disabled = ?, flow_concurrency = ?, pool_group = ?, worker_mode = ?,
              low_credit_threshold = ?, google_email = ?,
              pool_state = CASE WHEN ? = 1 AND status != 'offline' THEN 'disabled' WHEN ? = 0 AND pool_state = 'disabled' AND status != 'offline' THEN 'online' ELSE pool_state END
          WHERE id = ?
        `).run(nextName, nextDisabled, nextConcurrency, nextGroup, nextMode, nextThreshold, nextEmail, nextDisabled, nextDisabled, id);
      }

      dispatcherService.pushWorkerSettings(id);
      dispatcherService.poke();
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/admin/pool/nodes/:id/probe', requireAdmin, async (req: any, res) => {
    const result = await dispatcherService.triggerWorkerProbe(
      req.params.id,
      Boolean(req.body?.allowLaunch),
      req.body?.allowMenuPeek !== false,
      Boolean(req.body?.bringToFront)
    );
    if (!result.ok) {
      return res.status(409).json({ error: result.error || '该节点当前离线，无法触发实时检测' });
    }
    res.json({
      success: true,
      mode: result.mode,
      probe: result.probe || null,
      poolState: result.poolState,
      credits: result.credits
    });
  });

  app.post('/api/admin/pool/nodes/:id/screenshot', requireAdmin, async (req: any, res) => {
    try {
      const result = await dispatcherService.requestWorkerScreenshot(req.params.id);
      if (!result.ok) {
        return res.status(409).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/admin/pool/nodes/:id/open-flow', requireAdmin, async (req: any, res) => {
    try {
      const result = await dispatcherService.triggerOpenFlow(req.params.id);
      if (!result.ok) {
        return res.status(409).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/admin/pool/nodes/:id/restart-browser', requireAdmin, async (req: any, res) => {
    try {
      const result = await dispatcherService.triggerWorkerBrowserRecovery(
        req.params.id,
        '管理员手动触发受控浏览器安全重启',
        'manual'
      );
      if (!result.ok) {
        return res.status(409).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // ========= Zero-Config VM Pool Enrollment & Admin Approval =========
  app.post('/api/pool/enroll/request', (req: any, res) => {
    const machineId = typeof req.body?.machineId === 'string' ? req.body.machineId.trim() : '';
    if (!/^[a-zA-Z0-9_-]{6,128}$/.test(machineId)) {
      return res.status(400).json({ ok: false, error: '无效的设备标识' });
    }

    const hostname = typeof req.body?.hostname === 'string'
      ? req.body.hostname.trim().replace(/[^\w\u4e00-\u9fa5.-]/g, '').slice(0, 48)
      : 'VM';
    const nodeName = typeof req.body?.nodeName === 'string' && req.body.nodeName.trim()
      ? req.body.nodeName.trim().slice(0, 64)
      : (hostname || 'VM-Node');
    const googleEmail = typeof req.body?.googleEmail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.body.googleEmail.trim())
      ? req.body.googleEmail.trim().slice(0, 120).toLowerCase()
      : null;
    const credits = typeof req.body?.credits === 'number' && Number.isFinite(req.body.credits) && req.body.credits >= 0 && req.body.credits <= 10_000_000
      ? Math.floor(req.body.credits)
      : null;

    const rawIp = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().slice(0, 64);

    try {
      const pendingCount = (db.prepare("SELECT COUNT(*) as c FROM pool_enrollments WHERE status = 'pending'").get() as { c: number } | undefined)?.c || 0;
      const existing = db.prepare('SELECT id FROM pool_enrollments WHERE machine_id = ?').get(machineId) as { id: string } | undefined;
      if (!existing && pendingCount >= 50) {
        return res.status(429).json({ ok: false, error: '当前待审批的虚拟机过多，请管理员先处理现有申请' });
      }

      const requestId = existing ? existing.id : ('enr_' + crypto.randomBytes(8).toString('hex'));
      const pollSecret = crypto.randomBytes(24).toString('hex');

      if (existing) {
        db.prepare(`
          UPDATE pool_enrollments
          SET hostname = ?, node_name = ?, ip_address = ?, google_email = ?, credits = ?,
              status = 'pending', poll_secret = ?, issued_worker_id = NULL, issued_token = NULL,
              claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(hostname, nodeName, rawIp, googleEmail, credits, pollSecret, requestId);
      } else {
        db.prepare(`
          INSERT INTO pool_enrollments (
            id, machine_id, hostname, node_name, ip_address, google_email, credits,
            status, poll_secret
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(requestId, machineId, hostname, nodeName, rawIp, googleEmail, credits, pollSecret);
      }

      return res.json({ ok: true, requestId, pollSecret, status: 'pending' });
    } catch (e: any) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.get('/api/pool/enroll/status/:id', (req: any, res) => {
    const { id } = req.params;
    const secret = typeof req.query?.secret === 'string' ? req.query.secret.trim() : '';
    if (!id || !secret) {
      return res.status(400).json({ error: 'Missing enrollment credentials' });
    }

    const row = db.prepare('SELECT * FROM pool_enrollments WHERE id = ?').get(id) as any;
    if (!row || typeof row.poll_secret !== 'string') {
      return res.status(404).json({ error: 'Enrollment not found' });
    }

    const expectedBuf = Buffer.from(row.poll_secret, 'utf8');
    const actualBuf = Buffer.from(secret, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      return res.status(403).json({ error: 'Invalid enrollment secret' });
    }

    if (row.status === 'approved' && row.issued_token) {
      const tokenToDeliver = row.issued_token;
      db.prepare('UPDATE pool_enrollments SET issued_token = NULL, claimed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
      return res.json({
        status: 'approved',
        workerId: row.issued_worker_id,
        workerName: row.node_name,
        workerToken: tokenToDeliver,
        poolGroup: row.pool_group || 'default',
        flowConcurrency: normalizeFlowConcurrency(row.flow_concurrency ?? 2)
      });
    }

    return res.json({
      status: row.status,
      claimed: Boolean(row.claimed_at)
    });
  });

  app.get('/api/admin/pool/enrollments', requireAdmin, (req: any, res) => {
    try {
      const rows = db.prepare(`
        SELECT id, machine_id, hostname, node_name, ip_address, google_email, credits,
               status, pool_group, flow_concurrency, created_at, updated_at
        FROM pool_enrollments
        WHERE status = 'pending'
        ORDER BY datetime(updated_at) DESC
      `).all();
      res.json(rows);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/admin/pool/enrollments/:id/approve', requireAdmin, (req: any, res) => {
    const { id } = req.params;
    const enrollment = db.prepare('SELECT * FROM pool_enrollments WHERE id = ?').get(id) as any;
    if (!enrollment) return res.status(404).json({ error: '入池申请不存在' });
    if (enrollment.status !== 'pending') {
      return res.status(409).json({ error: '该入池申请已处理' });
    }

    const finalName = typeof req.body?.name === 'string' && req.body.name.trim()
      ? req.body.name.trim().slice(0, 64)
      : enrollment.node_name;
    const poolGroup = sanitizePoolGroup(req.body?.poolGroup ?? enrollment.pool_group, false);
    const flowConcurrency = normalizeFlowConcurrency(req.body?.flowConcurrency ?? enrollment.flow_concurrency ?? 2);
    const lowCreditThreshold = Number.isFinite(Number(req.body?.lowCreditThreshold))
      ? Math.max(0, Math.min(100000, Math.floor(Number(req.body.lowCreditThreshold))))
      : 20;

    const workerId = 'vm_' + crypto.createHash('sha256').update(String(enrollment.machine_id)).digest('hex').slice(0, 14);
    const workerToken = 'wk-' + crypto.randomBytes(24).toString('hex');

    try {
      db.transaction(() => {
        const existingWorker = db.prepare('SELECT id FROM workers WHERE id = ?').get(workerId) as { id: string } | undefined;
        if (existingWorker) {
          db.prepare(`
            UPDATE workers
            SET name = ?, token = ?, concurrency = ?, capabilities = ?,
                worker_mode = 'pool', pool_group = ?, is_disabled = 0,
                flow_concurrency = ?, low_credit_threshold = ?,
                google_email = COALESCE(?, google_email),
                credits = COALESCE(?, credits),
                pool_state = 'offline', cooling_until = NULL, last_error = NULL
            WHERE id = ?
          `).run(
            finalName,
            workerToken,
            flowConcurrency,
            JSON.stringify(['gemini_image', 'flow_video']),
            poolGroup,
            flowConcurrency,
            lowCreditThreshold,
            enrollment.google_email || null,
            enrollment.credits !== null && enrollment.credits !== undefined ? enrollment.credits : null,
            workerId
          );
        } else {
          db.prepare(`
            INSERT INTO workers (
              id, name, token, ip_address, concurrency, capabilities, config, status,
              worker_mode, pool_group, pool_state, is_disabled, flow_concurrency,
              low_credit_threshold, google_email, credits
            ) VALUES (?, ?, ?, ?, ?, ?, '{}', 'offline', 'pool', ?, 'offline', 0, ?, ?, ?, ?)
          `).run(
            workerId,
            finalName,
            workerToken,
            enrollment.ip_address || null,
            flowConcurrency,
            JSON.stringify(['gemini_image', 'flow_video']),
            poolGroup,
            flowConcurrency,
            lowCreditThreshold,
            enrollment.google_email || null,
            enrollment.credits !== null && enrollment.credits !== undefined ? enrollment.credits : null
          );
        }

        db.prepare(`
          UPDATE pool_enrollments
          SET status = 'approved', node_name = ?, pool_group = ?, flow_concurrency = ?,
              issued_worker_id = ?, issued_token = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(finalName, poolGroup, flowConcurrency, workerId, workerToken, id);
      })();

      res.json({ success: true, workerId, name: finalName, poolGroup, flowConcurrency });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/admin/pool/enrollments/:id/reject', requireAdmin, (req: any, res) => {
    const { id } = req.params;
    try {
      db.prepare("UPDATE pool_enrollments SET status = 'rejected', issued_token = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Serve the full-auto VM pool bootstrap script publicly
  app.get('/pool_install.ps1', (req, res) => {
    const psPath = path.join(__dirname, 'pool_install.ps1');
    if (fs.existsSync(psPath)) {
      let content = fs.readFileSync(psPath, 'utf8');
      const proto = req.get('x-forwarded-proto') === 'https' || req.protocol === 'https' ? 'https' : 'http';
      const rawHost = (req.get('x-forwarded-host') || req.get('host') || 'localhost:4000').split(',')[0].trim();
      if (/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost)) {
        content = content.replace('__SERVER_ORIGIN__', `${proto}://${rawHost}`);
      }
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.send(content);
    } else {
      res.status(404).send('Script not found');
    }
  });

  // Serve the installation script publicly
  app.get('/worker_install.ps1', (req, res) => {
    const psPath = path.join(__dirname, 'worker_install.ps1');
    if (fs.existsSync(psPath)) {
        let content = fs.readFileSync(psPath, 'utf8');
        const proto = req.get('x-forwarded-proto') === 'https' || req.protocol === 'https' ? 'https' : 'http';
        const rawHost = (req.get('x-forwarded-host') || req.get('host') || 'localhost:4000').split(',')[0].trim();
        if (/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost)) {
          content = content.replace('__SERVER_ORIGIN__', `${proto}://${rawHost}`);
        }
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send(content);
    } else {
        res.status(404).send('Script not found');
    }
  });

  // Lightweight worker package version fingerprint (auto-syncs worker_dist before hashing)
  app.get('/api/worker/version', (req, res) => {
    try {
      const { version } = syncWorkerDist(__dirname);
      if (!version || version === 'missing') return res.status(404).type('text/plain').send('missing');
      res.set('Cache-Control', 'no-store');
      res.type('text/plain').send(version);
    } catch (e: any) {
      res.status(500).type('text/plain').send('error');
    }
  });

  // Worker binary/dist download (always fresh from source)
  app.get('/api/worker/download', (req, res) => {
    try {
      syncWorkerDist(__dirname);
      const workerDist = path.join(__dirname, 'worker_dist');
      if (!fs.existsSync(workerDist)) {
          return res.status(404).json({ error: 'worker_dist not found. Run npm run build-worker first.' });
      }

      const zip = new AdmZip();
      zip.addLocalFolder(workerDist);
      const buffer = zip.toBuffer();

      res.set('Content-Type', 'application/zip');
      res.set('Content-Disposition', 'attachment; filename=worker_dist.zip');
      res.send(buffer);
    } catch (e: any) {
      res.status(500).send(e.message);
    }
  });

  // Authenticated OTA bundle endpoint for zero-touch worker self-update
  app.get('/api/worker/ota-bundle', (req: any, res) => {
    const authHeader = typeof req.get('authorization') === 'string' ? req.get('authorization') : '';
    const bearerToken = authHeader.match(/^Bearer (.+)$/i)?.[1]?.trim();
    const isAuthenticatedWorker = Boolean(
      bearerToken &&
        db.prepare('SELECT id FROM workers WHERE token = ? AND id != ?').get(bearerToken, 'local-server-id')
    );
    const isAuthenticatedAdmin = req.session?.user?.role === 'admin';
    if (!isAuthenticatedWorker && !isAuthenticatedAdmin) {
      return res.status(401).json({ error: 'Worker authentication required' });
    }
    try {
      const bundle = buildWorkerOtaBundle(__dirname);
      res.set('Cache-Control', 'no-store');
      res.json(bundle);
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Failed to build OTA bundle' });
    }
  });

  // Admin endpoint to immediately push OTA update to all outdated connected workers
  app.post('/api/admin/workers/push-update', (req: any, res) => {
    if (!req.session?.user || req.session.user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    try {
      const result = dispatcherService.broadcastWorkerUpdate('管理员手动推送节点程序更新', true);
      res.json({ ok: true, ...result });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || '推送节点更新失败' });
    }
  });

  // Media endpoint so workers can download the required video / cover images
  app.get('/api/worker/media', (req: any, res) => {
    const authHeader = typeof req.get('authorization') === 'string' ? req.get('authorization') : '';
    const bearerToken = authHeader.match(/^Bearer (.+)$/i)?.[1]?.trim();
    const isAuthenticatedWorker = Boolean(
      bearerToken &&
        db.prepare('SELECT id FROM workers WHERE token = ? AND id != ?').get(bearerToken, 'local-server-id')
    );
    const isAuthenticatedSession = Boolean(req.session?.user?.id);
    if (!isAuthenticatedWorker && !isAuthenticatedSession) {
      return res.status(401).send('Worker authentication required');
    }

    const { path: relativePath } = req.query as { path?: string };
    if (typeof relativePath !== 'string' || !relativePath.trim() || relativePath.includes('\0')) {
      return res.status(400).send('Missing path');
    }

    const cleanPath = relativePath.trim().replace(/^\/+/, '');
    const normalizedPath = cleanPath.replace(/\\/g, '/');
    const pathSegments = normalizedPath.split('/').filter(Boolean);
    if (pathSegments.length === 0 || pathSegments.some((seg) => seg === '.' || seg === '..')) {
      return res.status(400).send('Invalid path');
    }

    const allowedBaseDirs = Array.from(
      new Set([
        path.resolve(__dirname, 'download'),
        path.resolve(__dirname, 'uploads'),
        path.resolve(process.cwd(), 'download'),
        path.resolve(process.cwd(), 'uploads'),
      ])
    );

    const isInsideAllowedBase = (candidatePath: string): boolean => {
      const resolved = path.resolve(candidatePath);
      return allowedBaseDirs.some(
        (baseDir) => resolved === baseDir || resolved.startsWith(baseDir + path.sep)
      );
    };

    const localDirMappedPath = normalizedPath.startsWith('downloads/')
      ? normalizedPath.replace(/^downloads\//, 'download/')
      : normalizedPath;

    const candidates = [
      path.resolve(__dirname, normalizedPath),
      path.resolve(process.cwd(), normalizedPath),
      path.resolve(__dirname, localDirMappedPath),
      path.resolve(process.cwd(), localDirMappedPath),
      path.resolve(__dirname, 'download', 'videos', normalizedPath),
      path.resolve(process.cwd(), 'download', 'videos', normalizedPath),
      path.resolve(__dirname, 'download', normalizedPath),
      path.resolve(__dirname, 'uploads', normalizedPath),
      path.resolve(process.cwd(), 'download', normalizedPath),
      path.resolve(process.cwd(), 'uploads', normalizedPath),
    ];

    for (const candidate of candidates) {
      if (!isInsideAllowedBase(candidate)) continue;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return res.sendFile(candidate);
      }
    }

    const searchFileRecursively = (dir: string, suffix: string): string | null => {
      if (!fs.existsSync(dir)) return null;
      try {
        const files = fs.readdirSync(dir);
        for (const file of files) {
          const fullPath = path.resolve(dir, file);
          if (!isInsideAllowedBase(fullPath)) continue;
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) {
            const found = searchFileRecursively(fullPath, suffix);
            if (found) return found;
          } else if (stat.isFile()) {
            const normFull = fullPath.replace(/\\/g, '/');
            if (normFull.endsWith(suffix)) {
              return fullPath;
            }
          }
        }
      } catch (e) {}
      return null;
    };

    const suffixToMatch = '/' + normalizedPath;
    for (const base of allowedBaseDirs) {
      const found = searchFileRecursively(base, suffixToMatch);
      if (found) {
        console.log(`[Media API] Deep match found (path suffix): ${found}`);
        return res.sendFile(found);
      }
    }

    const baseName = path.basename(normalizedPath);
    if (baseName && baseName !== '.' && baseName !== '..') {
      for (const base of allowedBaseDirs) {
        const found = searchFileRecursively(base, '/' + baseName);
        if (found) {
          console.log(`[Media API] Deep match found (basename suffix): ${found}`);
          return res.sendFile(found);
        }
      }
    }

    res.status(404).send('Media file not found');
  });

  // Dynamic script delivery (Stateless / zero config update)
  app.get('/api/worker/note-info/:id', (req, res) => {
    const { id } = req.params;
    try {
      const note = db.prepare('SELECT is_draft FROM xhs_notes WHERE id = ?').get(id) as any;
      if (note) {
        res.json({ is_draft: note.is_draft });
      } else {
        res.status(404).json({ error: 'Note not found' });
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get('/api/worker/script/:name', (req, res) => {
    const { name } = req.params;
    const safeName = path.basename(name);
    const scriptPath = path.join(__dirname, safeName);
    
    if (fs.existsSync(scriptPath)) {
      res.sendFile(scriptPath);
    } else {
      res.status(404).send('Script not found');
    }
  });

  // Worker API
  app.post('/api/worker/upload-result', async (req, res) => {
    const { token, jobId, base64Data, filename } = req.body;
    if (!token || !jobId || !base64Data || !filename) {
      console.warn(`[Worker Upload] Missing fields for job ${jobId}:`, { hasToken: !!token, hasJobId: !!jobId, hasData: !!base64Data, hasFilename: !!filename });
      return res.status(400).json({ error: 'Missing fields' });
    }

    // Verify token
    const worker = db.prepare('SELECT id, name FROM workers WHERE token = ?').get(token) as any;
    if (!worker) {
      console.warn(`[Worker Upload] Unregistered worker tried to upload. Token: ${token.substring(0, 8)}...`);
      return res.status(401).json({ error: 'Invalid worker token' });
    }

    console.log(`[Worker Upload] Worker ${worker.name} is uploading ${filename} for Job ${jobId}`);

    try {
      const task = db.prepare('SELECT user_id, type FROM tasks WHERE id = ?').get(jobId) as any;
      if (!task) return res.status(404).json({ error: 'Task not found' });

      // Build target dir
      let targetDir = path.join(__dirname, 'download');
      
      const userDownloadDir = path.join(targetDir, String(task.user_id));
      if (!fs.existsSync(userDownloadDir)) fs.mkdirSync(userDownloadDir, { recursive: true });

      const filePath = path.join(userDownloadDir, filename);
      fs.writeFileSync(filePath, Buffer.from(base64Data, 'base64'));

      // Log asset to db
      const relativePath = `${task.user_id}/${filename}`;
      db.prepare('INSERT OR IGNORE INTO assets (user_id, type, job_id, file_path) VALUES (?, ?, ?, ?)').run(task.user_id, task.type, jobId, relativePath);

      // Safely load, parse, append, and save result_files to avoid any escaping or version compatibility issues with json_insert
      const currentTask = db.prepare('SELECT result_files FROM tasks WHERE id = ?').get(jobId) as any;
      let resultFiles: string[] = [];
      if (currentTask && currentTask.result_files) {
        try {
          resultFiles = JSON.parse(currentTask.result_files);
          if (!Array.isArray(resultFiles)) resultFiles = [];
        } catch (e) {
          resultFiles = [];
        }
      }
      if (!resultFiles.includes(relativePath)) {
        resultFiles.push(relativePath);
      }

      db.prepare('UPDATE tasks SET status = ?, progress = 100, result_files = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run('completed', JSON.stringify(resultFiles), jobId);

      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  const taskDir = path.join(__dirname, "task");
  const historyDir = path.join(taskDir, "history");
  const downloadDir = path.join(__dirname, "download");
  const uploadsDir = path.join(__dirname, "uploads");
  const thumbnailsDir = path.join(__dirname, "thumbnails");
  const thumbDownloadsDir = path.join(thumbnailsDir, "downloads");
  const thumbUploadsDir = path.join(thumbnailsDir, "uploads");
  
  // Video directories
  const videoTaskDir = path.join(__dirname, "task_video");
  const videoHistoryDir = path.join(videoTaskDir, "history");
  const videoDownloadDir = path.join(__dirname, "download", "videos");
  const videoThumbDir = path.join(__dirname, "thumbnails", "videos");
  registerAiVideoWorkerRoutes(app, videoDownloadDir, videoThumbDir, downloadDir);
  const bgmDir = path.join(__dirname, "bgm");

  // Fast cached MP4/MOV video duration reader (reads moov->mvhd in <1ms without spawning a process; falls back to ffprobe/ffmpeg for non-MP4)
  const resolvedVideoDownloadRoot = path.resolve(videoDownloadDir);
  const videoDurationCache = new Map<string, { mtimeMs: number; size: number; durationSec: number | null }>();
  const pendingDurationProbes = new Set<string>();
  const VIDEO_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

  const readMp4DurationFast = (absPath: string): number | null => {
    let fd: number | null = null;
    try {
      const stat = fs.statSync(absPath);
      const fileSize = stat.size;
      if (fileSize < 32) return null;

      fd = fs.openSync(absPath, 'r');
      const headerBuf = Buffer.alloc(16);
      let offset = 0;

      for (let boxCount = 0; boxCount < 64 && offset + 8 <= fileSize; boxCount++) {
        const readLen = Math.min(16, fileSize - offset);
        const bytes = fs.readSync(fd, headerBuf, 0, readLen, offset);
        if (bytes < 8) break;

        let boxSize = headerBuf.readUInt32BE(0);
        const boxType = headerBuf.toString('ascii', 4, 8);
        let headerSize = 8;

        if (boxSize === 1) {
          if (bytes < 16) break;
          boxSize = Number(headerBuf.readBigUInt64BE(8));
          headerSize = 16;
        } else if (boxSize === 0) {
          boxSize = fileSize - offset;
        }

        if (!Number.isFinite(boxSize) || boxSize < headerSize || offset + boxSize > fileSize) {
          break;
        }

        if (boxType === 'moov') {
          const payloadLen = boxSize - headerSize;
          if (payloadLen <= 0 || payloadLen > 16 * 1024 * 1024) return null;
          const moovBuf = Buffer.alloc(payloadLen);
          const got = fs.readSync(fd, moovBuf, 0, payloadLen, offset + headerSize);
          if (got < 16) return null;

          let pos = 0;
          let mvhdTimescale = 0;
          let bestSec: number | null = null;

          while (pos + 8 <= got) {
            let childSize = moovBuf.readUInt32BE(pos);
            const childType = moovBuf.toString('ascii', pos + 4, pos + 8);
            let childHeader = 8;
            if (childSize === 1 && pos + 16 <= got) {
              childSize = Number(moovBuf.readBigUInt64BE(pos + 8));
              childHeader = 16;
            } else if (childSize === 0) {
              childSize = got - pos;
            }
            if (childSize < childHeader || pos + childSize > got) break;

            const dataStart = pos + childHeader;
            const childEnd = pos + childSize;

            if (childType === 'mvhd' && dataStart + 20 <= childEnd) {
              const version = moovBuf[dataStart];
              let timescale = 0;
              let duration = 0;
              if (version === 1 && dataStart + 32 <= childEnd) {
                timescale = moovBuf.readUInt32BE(dataStart + 20);
                duration = Number(moovBuf.readBigUInt64BE(dataStart + 24));
              } else if (version === 0) {
                timescale = moovBuf.readUInt32BE(dataStart + 12);
                duration = moovBuf.readUInt32BE(dataStart + 16);
              }
              if (timescale > 0) {
                mvhdTimescale = timescale;
                if (Number.isFinite(duration) && duration > 0) {
                  const sec = duration / timescale;
                  if (sec > 0 && sec < 86400) {
                    return Math.round(sec * 10) / 10;
                  }
                }
              }
            } else if (childType === 'mvex' && mvhdTimescale > 0) {
              // Fragmented MP4 fallback: mvex -> mehd
              let mPos = dataStart;
              while (mPos + 8 <= childEnd) {
                let subSize = moovBuf.readUInt32BE(mPos);
                const subType = moovBuf.toString('ascii', mPos + 4, mPos + 8);
                let subHeader = 8;
                if (subSize === 1 && mPos + 16 <= childEnd) {
                  subSize = Number(moovBuf.readBigUInt64BE(mPos + 8));
                  subHeader = 16;
                } else if (subSize === 0) {
                  subSize = childEnd - mPos;
                }
                if (subSize < subHeader || mPos + subSize > childEnd) break;
                if (subType === 'mehd') {
                  const mehdStart = mPos + subHeader;
                  const mehdEnd = mPos + subSize;
                  if (mehdStart + 8 <= mehdEnd) {
                    const ver = moovBuf[mehdStart];
                    let fragDur = 0;
                    if (ver === 1 && mehdStart + 12 <= mehdEnd) {
                      fragDur = Number(moovBuf.readBigUInt64BE(mehdStart + 4));
                    } else if (ver === 0) {
                      fragDur = moovBuf.readUInt32BE(mehdStart + 4);
                    }
                    if (Number.isFinite(fragDur) && fragDur > 0) {
                      const sec = fragDur / mvhdTimescale;
                      if (sec > 0 && sec < 86400) bestSec = Math.round(sec * 10) / 10;
                    }
                  }
                }
                mPos += subSize;
              }
            }

            pos += childSize;
          }
          return bestSec;
        }

        offset += boxSize;
      }
      return null;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  };

  const resolveVideoAbsPathForDuration = (rawPath: string | null | undefined, userId?: number | string | null): string | null => {
    if (!rawPath || typeof rawPath !== 'string') return null;
    const normalized = rawPath.replace(/\\/g, '/').trim().replace(/^\/+/, '');
    if (!normalized || VIDEO_IMAGE_EXT_RE.test(normalized)) return null;

    const clean = normalized
      .replace(/^downloads\/videos\//i, '')
      .replace(/^download\/videos\//i, '');
    if (!clean) return null;

    const candidates: string[] = [path.resolve(videoDownloadDir, clean)];
    const baseName = path.basename(clean);
    if (userId !== undefined && userId !== null && String(userId).trim()) {
      candidates.push(path.resolve(videoDownloadDir, String(userId).trim(), baseName));
    }
    candidates.push(path.resolve(videoDownloadDir, baseName));

    for (const candidate of candidates) {
      if (!candidate.startsWith(resolvedVideoDownloadRoot + path.sep)) continue;
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {}
    }
    return null;
  };

  const probeVideoDurationAsync = (absPath: string, mtimeMs: number, size: number) => {
    if (pendingDurationProbes.has(absPath)) return;
    pendingDurationProbes.add(absPath);

    const runCmd = (bin: string, args: string[]) =>
      new Promise<string>((resolve) => {
        execFile(bin, args, { timeout: 6000, maxBuffer: 1024 * 1024 }, (_err, stdout, stderr) => {
          resolve(`${stdout || ''}\n${stderr || ''}`);
        });
      });

    setImmediate(async () => {
      try {
        let detected: number | null = null;
        const ffprobeOut = await runCmd('ffprobe', [
          '-v', 'error',
          '-show_entries', 'format=duration',
          '-of', 'default=noprint_wrappers=1:nokey=1',
          absPath,
        ]);
        const parsedProbe = parseFloat(ffprobeOut.trim());
        if (Number.isFinite(parsedProbe) && parsedProbe > 0 && parsedProbe < 86400) {
          detected = Math.round(parsedProbe * 10) / 10;
        }

        if (detected === null) {
          const bins = Array.from(new Set(['ffmpeg', ffmpegInstaller?.path].filter(Boolean) as string[]));
          for (const bin of bins) {
            const out = await runCmd(bin, ['-hide_banner', '-i', absPath]);
            const m = out.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/i);
            if (m) {
              const sec = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
              if (Number.isFinite(sec) && sec > 0 && sec < 86400) {
                detected = Math.round(sec * 10) / 10;
                break;
              }
            }
          }
        }

        if (detected !== null) {
          videoDurationCache.set(absPath, { mtimeMs, size, durationSec: detected });
        }
      } catch {
        // ignore probe errors
      } finally {
        pendingDurationProbes.delete(absPath);
      }
    });
  };

  const getVideoDurationSecCached = (rawPath: string | null | undefined, userId?: number | string | null): number | null => {
    const absPath = resolveVideoAbsPathForDuration(rawPath, userId);
    if (!absPath) return null;
    try {
      const stat = fs.statSync(absPath);
      const cached = videoDurationCache.get(absPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.durationSec;
      }
      const durationSec = readMp4DurationFast(absPath);
      if (videoDurationCache.size > 2000) {
        const firstKey = videoDurationCache.keys().next().value;
        if (firstKey) videoDurationCache.delete(firstKey);
      }
      videoDurationCache.set(absPath, { mtimeMs: stat.mtimeMs, size: stat.size, durationSec });
      if (durationSec === null) {
        probeVideoDurationAsync(absPath, stat.mtimeMs, stat.size);
      }
      return durationSec;
    } catch {
      return null;
    }
  };
  
  const tempZipsDir = path.join(uploadsDir, "temp_zips");
  const dirs = [taskDir, historyDir, downloadDir, uploadsDir, thumbnailsDir, thumbDownloadsDir, thumbUploadsDir, tempZipsDir];
  dirs.forEach(dir => { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); });

  // Clean up any remaining temp zips from previous runs on startup
  try {
    if (fs.existsSync(tempZipsDir)) {
      const files = fs.readdirSync(tempZipsDir);
      for (const f of files) {
        fs.unlinkSync(path.join(tempZipsDir, f));
      }
      console.log('[XHS Pack] Cleaned up previous temporary zip files on startup');
    }
  } catch (cleanupErr) {
    console.warn('Failed to clean previous temp zip files:', cleanupErr);
  }

  // Sync function to populate DB from existing files
  const syncFilesToDb = () => {
    console.log('🔄 Starting DB sync with existing files...');
    const toSqliteTimestamp = (date: Date) => {
        const d = Number.isFinite(date.getTime()) ? date : new Date();
        return d.toISOString().replace('T', ' ').slice(0, 19);
    };
    
    // Sync Tasks
    const syncTasks = (baseDir: string, type: string) => {
        const getJsonFiles = (dir: string): string[] => {
            let results: string[] = [];
            if (!fs.existsSync(dir)) return results;
            const items = fs.readdirSync(dir);
            for (const item of items) {
                const fullPath = path.join(dir, item);
                if (fs.statSync(fullPath).isDirectory()) {
                    results = [...results, ...getJsonFiles(fullPath)];
                } else if (item.endsWith('.json')) {
                    results.push(fullPath);
                }
            }
            return results;
        };

        const jsonFiles = getJsonFiles(baseDir);
        for (const filePath of jsonFiles) {
            try {
                const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
                const filename = path.basename(filePath);
                const jobId = filename.replace('.json', '');
                
                let userId = data.userId;
                if (userId === undefined) {
                    const matches = filename.match(/task_(?:video_|aivideo_)?(\d+)_/);
                    if (matches) userId = parseInt(matches[1]);
                }
                if (!userId) userId = 1; // Default to admin if unknown

                const stat = fs.statSync(filePath);
                const isHistory = filePath.split(path.sep).includes('history');
                const subTasks = Array.isArray(data) ? data : (Array.isArray(data?.tasks) ? data.tasks : []);
                const resultFiles: string[] = [];
                for (const t of subTasks) {
                    if (Array.isArray(t?.downloadedFiles)) {
                        for (const f of t.downloadedFiles) {
                            if (typeof f === 'string' && f && !resultFiles.includes(f)) resultFiles.push(f);
                        }
                    }
                }
                if (typeof data?.videoPath === 'string' && data.videoPath && !resultFiles.includes(data.videoPath)) {
                    resultFiles.push(data.videoPath);
                }

                let status = isHistory ? 'completed' : 'pending';
                if (isHistory && subTasks.length > 0) {
                    const hasFailedSubtask = subTasks.some((t: any) => t?.status === 'failed');
                    if (hasFailedSubtask || (type === 'ai_video' && resultFiles.length === 0)) {
                        status = 'failed';
                    }
                }
                const progress = status === 'completed' ? 100 : 0;
                
                db.prepare('INSERT OR IGNORE INTO tasks (id, user_id, type, data, status, progress, result_files, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
                    jobId, userId, type, JSON.stringify(data), status, progress, JSON.stringify(resultFiles),
                    toSqliteTimestamp(stat.birthtime), toSqliteTimestamp(stat.mtime)
                );
            } catch(e) {}
        }
    };

    syncTasks(taskDir, 'image');
    syncTasks(videoTaskDir, 'video');
    syncTasks(aiVideoTaskDir, 'ai_video');

    // Sync Assets
    const syncAssets = (baseDir: string, type: string, rootDir: string) => {
        const getFiles = (dir: string): string[] => {
            let results: string[] = [];
            if (!fs.existsSync(dir)) return results;
            const items = fs.readdirSync(dir);
            for (const item of items) {
                const fullPath = path.join(dir, item);
                if (fs.statSync(fullPath).isDirectory()) {
                    if (item !== 'history') results = [...results, ...getFiles(fullPath)];
                } else {
                    const ext = path.extname(item).toLowerCase();
                    if (type === 'image' && ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) {
                        results.push(fullPath);
                    } else if (type === 'video' && ['.mp4', '.webm', '.mov'].includes(ext)) {
                        results.push(fullPath);
                    }
                }
            }
            return results;
        };

        const files = getFiles(baseDir);
        for (const filePath of files) {
            try {
                const relativePath = path.relative(rootDir, filePath).replace(/\\/g, '/');
                const pathParts = relativePath.split('/');
                let userId = parseInt(pathParts[0]);
                if (isNaN(userId)) userId = 1;

                const stat = fs.statSync(filePath);
                db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path, created_at) VALUES (?, ?, ?, ?)').run(
                    userId, type, relativePath, toSqliteTimestamp(stat.birthtime)
                );
            } catch(e) {}
        }
    };

    syncAssets(downloadDir, 'image', downloadDir);
    syncAssets(videoDownloadDir, 'video', videoDownloadDir);
    syncAssets(uploadsDir, 'upload', __dirname); // Uploads include the "uploads/" prefix in Assets table

    try {
        // Fix existing broken gallery images by converting 'uploads/...' records to 'upload' type instead of 'image'
        db.prepare("UPDATE assets SET type = 'upload' WHERE file_path LIKE 'uploads/%' AND type = 'image'").run();
        
        // Fix stuck running tasks on reboot
        db.prepare("UPDATE tasks SET status = 'error' WHERE status = 'running'").run();

        // Normalize legacy ISO-8601 ('T'...'Z') timestamps so ORDER BY created_at DESC sorts chronologically
        db.prepare("UPDATE tasks SET created_at = datetime(created_at) WHERE created_at LIKE '%T%'").run();
        db.prepare("UPDATE tasks SET updated_at = datetime(updated_at) WHERE updated_at LIKE '%T%'").run();
        db.prepare("UPDATE assets SET created_at = datetime(created_at) WHERE created_at LIKE '%T%'").run();

        // Repair previously synced history tasks whose outer status was blindly marked 'completed' despite failed subtasks
        try {
            const completedTasks = db.prepare("SELECT id, type, data, result_files FROM tasks WHERE status = 'completed' AND type IN ('image', 'ai_video')").all() as any[];
            for (const row of completedTasks) {
                try {
                    const parsed = JSON.parse(row.data || '{}');
                    const subTasks = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.tasks) ? parsed.tasks : []);
                    if (subTasks.length === 0) continue;

                    const collectedFiles: string[] = [];
                    for (const t of subTasks) {
                        if (Array.isArray(t?.downloadedFiles)) {
                            for (const f of t.downloadedFiles) {
                                if (typeof f === 'string' && f && !collectedFiles.includes(f)) collectedFiles.push(f);
                            }
                        }
                    }
                    const existingResultFiles = (() => {
                        try {
                            const arr = JSON.parse(row.result_files || '[]');
                            return Array.isArray(arr) ? arr : [];
                        } catch { return []; }
                    })();

                    const hasFailedSubtask = subTasks.some((t: any) => t?.status === 'failed');
                    if (hasFailedSubtask) {
                        db.prepare("UPDATE tasks SET status = 'failed' WHERE id = ?").run(row.id);
                    } else if (existingResultFiles.length === 0 && collectedFiles.length > 0) {
                        db.prepare("UPDATE tasks SET result_files = ?, progress = 100 WHERE id = ?").run(JSON.stringify(collectedFiles), row.id);
                    }
                } catch {}
            }
        } catch (repairErr: any) {
            console.warn("Failed to repair synced task statuses:", repairErr.message);
        }

        // Fix legacy incorrect client-render video paths in assets table
        try {
            // Delete conflicting duplicates
            db.prepare(`
                DELETE FROM assets 
                WHERE type = 'video' 
                AND file_path LIKE 'downloads/videos/%' 
                AND REPLACE(file_path, 'downloads/videos/', '') IN (SELECT file_path FROM assets WHERE type = 'video')
            `).run();

            // Normalize remaining records
            db.prepare("UPDATE assets SET file_path = REPLACE(file_path, 'downloads/videos/', '') WHERE type = 'video' AND file_path LIKE 'downloads/videos/%'").run();
        } catch (dbErr: any) {
            console.error("Failed to run video path migration on database assets table:", dbErr.message);
        }
    } catch(e) {
        console.error("Failed to migrate asset types or fix stuck tasks", e);
    }

    console.log('✅ DB sync complete.');
  };

  syncFilesToDb();

  // Serve static files with explicit CORS headers to avoid canvas taint errors during client-side WebCodecs rendering
  const serveStaticWithCors = (dir: string) => {
    return express.static(dir, {
      setHeaders: (res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', '*');
      }
    });
  };

  app.use("/downloads", serveStaticWithCors(downloadDir));
  app.use("/uploads", serveStaticWithCors(uploadsDir));
  app.use("/bgm", serveStaticWithCors(bgmDir));

  // BGM List API
  app.get("/api/bgm", (req, res) => {
    try {
      const files = fs.readdirSync(bgmDir).filter(f => f.endsWith('.mp3') || f.endsWith('.wav'));
      res.json(files);
    } catch (e) {
      res.json([]);
    }
  });

  // Video Task Execution API (Server-side FFmpeg rendering — admin only)
  app.post("/api/video/execute", requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    if (user.role !== 'admin') {
      return res.status(403).json({ error: '仅管理员可使用服务器渲染视频，普通用户默认使用本机渲染。' });
    }
    const taskData = req.body;
    
    // Process base64 images
    const userUploadsDir = path.join(getUserStoragePath(req, uploadsDir));
    if (!fs.existsSync(userUploadsDir)) fs.mkdirSync(userUploadsDir, { recursive: true });

    if (taskData.xhsCoverImage && taskData.xhsCoverImage.startsWith('data:image')) {
      const matches = taskData.xhsCoverImage.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
      if (matches) {
        const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
        const base64Data = matches[2];
        const filename = `ref_xhs_cover_${Date.now()}_${Math.floor(Math.random()*10000)}.${ext}`;
        const relativePath = path.join(user.id.toString(), filename);
        fs.writeFileSync(path.join(userUploadsDir, filename), base64Data, 'base64');
        try { db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path) VALUES (?, ?, ?)').run(user.id, 'upload', `uploads/${relativePath}`); } catch(e) {}
        taskData.xhsCoverImage = `/uploads/${user.id}/${filename}`;
      }
    }

    if (taskData.storyboards) {
      taskData.storyboards.forEach((sb: any) => {
        if (sb.image && sb.image.startsWith('data:image')) {
          const matches = sb.image.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
          if (matches) {
            const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
            const base64Data = matches[2];
            const filename = `ref_vid_${Date.now()}_${Math.floor(Math.random()*10000)}.${ext}`;
            const relativePath = path.join(user.id.toString(), filename);
            fs.writeFileSync(path.join(userUploadsDir, filename), base64Data, 'base64');
            
            // Register upload in assets table
            try {
              db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path) VALUES (?, ?, ?)').run(user.id, 'upload', `uploads/${relativePath}`);
            } catch(e) {}

            sb.image = `/uploads/${user.id}/${filename}`;
          }
        }
      });
    }

    const jobId = `task_video_${user.id}_${Date.now()}`;
    const filename = `${jobId}.json`;
    const userVideoTaskDir = path.join(getUserStoragePath(req, videoTaskDir));
    if (!fs.existsSync(userVideoTaskDir)) fs.mkdirSync(userVideoTaskDir, { recursive: true });

    const finalTaskData = { ...taskData, userId: user.id, id: jobId };
    // File writing moved to dispatcherService to allow remote distribution logic
    // fs.writeFileSync(path.join(userVideoTaskDir, filename), JSON.stringify(finalTaskData, null, 2));

    // Register job in DB
    db.prepare('INSERT INTO tasks (id, user_id, type, data, status) VALUES (?, ?, ?, ?, ?)').run(
      jobId, 
      user.id, 
      'video', 
      JSON.stringify(finalTaskData), 
      'pending'
    );

    dispatcherService.poke();

    res.json({ status: "ok", message: "Video task queued", filename, jobId });
  });

  // Client-side Video Rendering Completion and Audio Merge API
  app.post("/api/video/client-render-complete", requireAuth, checkAccess, express.json({ limit: "500mb" }), async (req: any, res) => {
    const user = req.session.user;
    const { jobId, taskData, videoBase64 } = req.body;

    if (!jobId || !taskData || !videoBase64) {
      return res.status(400).json({ error: "缺少必要参数！" });
    }

    try {
      // 0. Clean up base64 images inside taskData and write them to disk as physical files
      const userUploadsDir = path.join(uploadsDir, user.id.toString());
      if (!fs.existsSync(userUploadsDir)) fs.mkdirSync(userUploadsDir, { recursive: true });

      if (taskData.xhsCoverImage && taskData.xhsCoverImage.startsWith('data:image')) {
        const matches = taskData.xhsCoverImage.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
        if (matches) {
          const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
          const base64Data = matches[2];
          const filename = `ref_xhs_cover_${Date.now()}_${Math.floor(Math.random()*10000)}.${ext}`;
          const relativePath = path.join(user.id.toString(), filename);
          fs.writeFileSync(path.join(userUploadsDir, filename), base64Data, 'base64');
          try { db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path) VALUES (?, ?, ?)').run(user.id, 'upload', `uploads/${relativePath}`); } catch(e) {}
          taskData.xhsCoverImage = `/uploads/${user.id}/${filename}`;
        }
      }

      if (taskData.storyboards) {
        taskData.storyboards.forEach((sb: any) => {
          if (sb.image && sb.image.startsWith('data:image')) {
            const matches = sb.image.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
            if (matches) {
              const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
              const base64Data = matches[2];
              const filename = `ref_vid_${Date.now()}_${Math.floor(Math.random()*10000)}.${ext}`;
              const relativePath = path.join(user.id.toString(), filename);
              fs.writeFileSync(path.join(userUploadsDir, filename), base64Data, 'base64');
              try { db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path) VALUES (?, ?, ?)').run(user.id, 'upload', `uploads/${relativePath}`); } catch(e) {}
              sb.image = `/uploads/${user.id}/${filename}`;
            }
          }
        });
      }

      // 1. Prepare user video output directory and thumbnail directory
      const userVideoDownloadDir = path.join(videoDownloadDir, user.id.toString());
      if (!fs.existsSync(userVideoDownloadDir)) {
        fs.mkdirSync(userVideoDownloadDir, { recursive: true });
      }

      const userVideoThumbDir = path.join(videoThumbDir, user.id.toString());
      if (!fs.existsSync(userVideoThumbDir)) {
        fs.mkdirSync(userVideoThumbDir, { recursive: true });
      }

      // 2. Write the silent MP4 file from client
      const silentFilename = `silent_${jobId}.mp4`;
      const silentPath = path.join(userVideoDownloadDir, silentFilename);
      const silentBuffer = Buffer.from(videoBase64, 'base64');
      fs.writeFileSync(silentPath, silentBuffer);

      // 3. Setup final file path
      const finalFilename = `${jobId}.mp4`;
      const finalPath = path.join(userVideoDownloadDir, finalFilename);
      const thumbPath = path.join(userVideoThumbDir, `${jobId}.jpg`);

      // 4. Merge audio if BGM is present
      const isAudioMerged = req.body.isAudioMerged === true;
      const bgmName = taskData.bgm;
      let hasBgm = false;
      let bgmPath = "";
      if (bgmName && bgmName !== 'none' && !isAudioMerged) {
        bgmPath = path.join(bgmDir, bgmName);
        if (fs.existsSync(bgmPath)) {
          hasBgm = true;
        }
      }

      const { execa } = await import('execa');

      if (hasBgm) {
        console.log(`[ClientRender] Combining client video with BGM: ${bgmPath}`);
        try {
          // Fast stream copy: -c:v copy allows copying the compressed video frames instantly without decoding/encoding
          await execa('ffmpeg', [
            '-y',
            '-i', silentPath,
            '-i', bgmPath,
            '-map', '0:v:0',
            '-map', '1:a:0',
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-shortest',
            finalPath
          ]);
          // Clean up silent temporary file
          if (fs.existsSync(silentPath)) fs.unlinkSync(silentPath);
        } catch (e: any) {
          console.error('[ClientRender] FFmpeg merge failed, falling back to silent copy:', e.message);
          if (fs.existsSync(silentPath)) {
            fs.renameSync(silentPath, finalPath);
          }
        }
      } else {
        // No BGM, just rename silent file
        fs.renameSync(silentPath, finalPath);
      }

      // 5. Generate Thumbnail via FFmpeg
      try {
        await execa('ffmpeg', [
          '-ss', '00:00:01.000',
          '-i', finalPath,
          '-vframes', '1',
          '-q:v', '2',
          '-y',
          thumbPath
        ]);
      } catch (thumbErr: any) {
        console.error('[ClientRender] Thumbnail generation error:', thumbErr.message);
      }

      // 6. Write final task history and JSON definition to disk
      const finalTaskData = { 
        ...taskData, 
        outputVideo: `${user.id}/${finalFilename}`, 
        userId: user.id, 
        id: jobId 
      };

      // 6.5. Auto-generate XHS copy if not present
      const hasCopy = finalTaskData.xhsTitle || finalTaskData.xhsBody;
      if (!hasCopy) {
        console.log(`[ClientRender] [AI-GEN-BACKGROUND] 检测到当前客户端渲染视频没有小红书文案，启动后台 AI 自动生成...`);
        try {
          const result = await generateXhsCopyBackground(finalTaskData);
          if (result) {
            finalTaskData.xhsTitle = result.xhsTitle;
            finalTaskData.xhsBody = result.xhsBody;
            finalTaskData.xhsTags = result.xhsTags;
            console.log(`[ClientRender] [AI-GEN-BACKGROUND] 客户端渲染后台 AI 小红书文案生成成功：标题="${result.xhsTitle}"`);
          }
        } catch (xhsErr) {
          console.error('[ClientRender] [AI-GEN-BACKGROUND] 客户端渲染后台 AI 小红书文案生成失败:', xhsErr);
        }
      }

      const historyUserDir = path.join(videoHistoryDir, user.id.toString());
      if (!fs.existsSync(historyUserDir)) {
        fs.mkdirSync(historyUserDir, { recursive: true });
      }
      fs.writeFileSync(path.join(historyUserDir, `${jobId}.json`), JSON.stringify(finalTaskData, null, 2));

      // 7. Update SQLite Tasks DB
      const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(jobId) as any;
      if (existing) {
        db.prepare('UPDATE tasks SET status = ?, progress = ?, data = ?, result_files = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
          'completed',
          100,
          JSON.stringify(finalTaskData),
          JSON.stringify([`${user.id}/${finalFilename}`]),
          jobId
        );
      } else {
        db.prepare('INSERT INTO tasks (id, user_id, type, data, status, progress, result_files) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          jobId,
          user.id,
          'video',
          JSON.stringify(finalTaskData),
          'completed',
          100,
          JSON.stringify([`${user.id}/${finalFilename}`])
        );
      }

      // 7.5. Register completed video in the assets table for video library/gallery
      const relativeAssetPath = `${user.id}/${finalFilename}`;
      try {
        db.prepare('INSERT OR IGNORE INTO assets (user_id, job_id, type, file_path) VALUES (?, ?, ?, ?)').run(
          user.id,
          jobId,
          'video',
          relativeAssetPath
        );
        console.log(`[ClientRender] Registered completed video in assets table: ${relativeAssetPath}`);
      } catch (assetErr) {
        console.error('[ClientRender] Failed to register video in assets table:', assetErr);
      }

      console.log(`[ClientRender] Job ${jobId} successfully completed and registered in database.`);
      res.json({ status: "ok", message: "Client video saved successfully", outputVideo: `${user.id}/${finalFilename}` });

    } catch (err: any) {
      console.error('[ClientRender] Error finalizing client-rendered video:', err);
      res.status(500).json({ error: "服务器保存和合成视频失败: " + err.message });
    }
  });

  // Client Render Failed API - log rendering failures to server console/logs and update DB
  app.post("/api/video/client-render-failed", requireAuth, checkAccess, express.json(), (req: any, res) => {
    const { jobId, error } = req.body;
    const user = req.session.user;

    console.error(`\n[ClientRender] ❌ VIDEO RENDERING FAILED for jobId: ${jobId} (User: ${user?.username || 'unknown'})\nReason: ${error}\n`);

    try {
      if (videoJobProgress && typeof videoJobProgress.set === 'function') {
        videoJobProgress.set(jobId, { progress: 0, status: 'error', error: error });
      }

      const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(jobId) as any;
      if (existing) {
        let taskData = {};
        try {
          taskData = JSON.parse(existing.data);
        } catch (e) {}

        const finalTaskData = {
          ...taskData,
          error: error,
          statusMessage: `渲染失败: ${error}`
        };

        db.prepare('UPDATE tasks SET status = ?, progress = ?, data = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
          'error',
          0,
          JSON.stringify(finalTaskData),
          jobId
        );
      } else {
        const finalTaskData = {
          id: jobId,
          userId: user.id,
          error: error,
          statusMessage: `渲染失败: ${error}`
        };
        db.prepare('INSERT INTO tasks (id, user_id, type, data, status, progress) VALUES (?, ?, ?, ?, ?, ?)').run(
          jobId,
          user.id,
          'video',
          JSON.stringify(finalTaskData),
          'error',
          0
        );
      }

      res.json({ status: "ok", message: "Error logged and updated in database successfully." });
    } catch (dbErr: any) {
      console.error('[ClientRender] Error updating task status to error in DB:', dbErr);
      res.status(500).json({ error: "Failed to update error state in DB: " + dbErr.message });
    }
  });


  // Apple Style Video Repackager & Downloader (On-The-Fly MOV + iPhone Metadata)
  app.get("/api/video/download-apple", requireAuth, checkAccess, async (req: any, res) => {
    const user = req.session.user;
    const { videoPath } = req.query;

    if (typeof videoPath !== 'string' || !videoPath.trim() || videoPath.includes('\0')) {
      return res.status(400).json({ error: "缺少参数 videoPath！" });
    }

    const cleanVideoPath = videoPath.replace(/^\/+/, '').replace(/\\/g, '/');
    const resolvedVideoRoot = path.resolve(videoDownloadDir);
    const fullPath = path.resolve(resolvedVideoRoot, cleanVideoPath);
    if (!fullPath.startsWith(resolvedVideoRoot + path.sep)) {
      return res.status(400).json({ error: "非法的视频路径！" });
    }

    // Security check: ensure users only download their own videos unless they are an admin
    if (user.role !== 'admin') {
      const pathParts = cleanVideoPath.split('/');
      if (pathParts[0] !== user.id.toString()) {
        return res.status(403).json({ error: "越权访问：您无权下载此视频！" });
      }
    }

    const { execa } = await import('execa');
    const os = await import('os');

    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: "视频文件不存在！" });
    }

    // Generate Apple style filename based on the job ID or file creation time
    const baseName = path.basename(videoPath, '.mp4');
    const jobIdNum = Number(baseName);
    const creationDate = !isNaN(jobIdNum) ? new Date(jobIdNum) : new Date(fs.statSync(fullPath).birthtimeMs || Date.now());

    const pad = (n: number) => String(n).padStart(2, '0');
    const yyyy = creationDate.getFullYear();
    const mm = pad(creationDate.getMonth() + 1);
    const dd = pad(creationDate.getDate());
    const hh = pad(creationDate.getHours());
    const min = pad(creationDate.getMinutes());
    const ss = pad(creationDate.getSeconds());
    const appleFilename = `IMG_${yyyy}${mm}${dd}_${hh}${min}${ss}.MOV`;

    // Timezone offset for creationdate metadata (e.g., +08:00 or -07:00)
    const offsetMinutes = -creationDate.getTimezoneOffset();
    const offsetSign = offsetMinutes >= 0 ? '+' : '-';
    const offsetHours = pad(Math.floor(Math.abs(offsetMinutes) / 60));
    const offsetMins = pad(Math.abs(offsetMinutes) % 60);
    const tzOffsetStr = `${offsetSign}${offsetHours}:${offsetMins}`;

    // Format: 2026-07-04T10:28:54+08:00
    const creationDateStr = `${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}${tzOffsetStr}`;

    const tempMovPath = path.join(os.tmpdir(), `apple_${Date.now()}_${Math.floor(Math.random() * 10000)}.mov`);

    try {
      // Repackage to QuickTime MOV with stream copy and inject Apple camera metadata
      await execa('ffmpeg', [
        '-y',
        '-i', fullPath,
        '-c', 'copy',
        '-map_metadata', '-1',
        '-movflags', 'use_metadata_tags+faststart',
        '-metadata', `creation_time=${creationDate.toISOString()}`,
        '-metadata:g', 'com.apple.quicktime.make=Apple',
        '-metadata:g', 'com.apple.quicktime.model=iPhone 17 Pro Max',
        '-metadata:g', 'com.apple.quicktime.software=19.5',
        '-metadata:g', `com.apple.quicktime.creationdate=${creationDateStr}`,
        '-metadata:g', 'com.apple.quicktime.lens.make=Apple',
        '-metadata:g', 'com.apple.quicktime.lens.model=iPhone 17 Pro Max back triple camera 6.86mm f/1.9',
        '-metadata:g', 'com.apple.quicktime.lens.specification=13-120mm f/1.78-2.8',
        '-f', 'mov',
        tempMovPath
      ]);

      res.setHeader('Content-Disposition', `attachment; filename="${appleFilename}"`);
      res.setHeader('Content-Type', 'video/quicktime');

      res.sendFile(tempMovPath, (err) => {
        try {
          if (fs.existsSync(tempMovPath)) {
            fs.unlinkSync(tempMovPath);
          }
        } catch (cleanupErr) {
          console.error('[AppleDownload] Failed to clean up temp mov file:', cleanupErr);
        }
        if (err) {
          console.error('[AppleDownload] File sending error:', err);
        }
      });

    } catch (ffmpegErr: any) {
      console.error('[AppleDownload] FFmpeg packaging failed, falling back to direct MP4 download:', ffmpegErr.message);
      try {
        if (fs.existsSync(tempMovPath)) {
          fs.unlinkSync(tempMovPath);
        }
      } catch (e) {}

      res.setHeader('Content-Disposition', `attachment; filename="${appleFilename.replace('.MOV', '.mp4')}"`);
      res.setHeader('Content-Type', 'video/mp4');
      res.sendFile(fullPath);
    }
  });

  // Video Jobs API
  app.get("/api/video/jobs", requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    
    let query = 'SELECT tasks.*, users.username FROM tasks LEFT JOIN users ON tasks.user_id = users.id WHERE tasks.type = ?';
    let params: any[] = ['video'];

    if (user.role !== 'admin') {
      query += ' AND tasks.user_id = ?';
      params.push(user.id);
    }

    query += ' ORDER BY datetime(tasks.created_at) DESC LIMIT 100';

    try {
      const rows = db.prepare(query).all(...params) as any[];
      const jobs = rows.map(row => {
        const data = JSON.parse(row.data);
        const progressInfo = videoJobProgress.get(row.id);
        const resultFiles: string[] = JSON.parse(row.result_files || '[]');
        const primaryVideoPath = resultFiles[0] || data?.outputVideo || '';
        const videoDuration = primaryVideoPath ? getVideoDurationSecCached(primaryVideoPath, row.user_id) : null;
        
        return {
          id: row.id,
          userId: row.user_id,
          username: row.username,
          status: progressInfo ? progressInfo.status : row.status,
          progress: progressInfo ? progressInfo.progress : row.progress,
          statusMessage: progressInfo ? (progressInfo.error || '') : '',
          timestamp: new Date(row.created_at.endsWith('Z') ? row.created_at : row.created_at.replace(' ', 'T') + 'Z').getTime(),
          data: data,
          resultFiles,
          ...(videoDuration !== null ? { videoDuration } : {})
        };
      });
      res.json(jobs);
    } catch (e) {
      console.error('Failed to get video jobs from DB', e);
      res.status(500).json({ error: 'Database error' });
    }
  });

  // Processing Status API (Watermark removal)
  app.get("/api/processing-status", (req, res) => {
    res.json(Array.from(processingImages));
  });

  // Thumbnail generation endpoint
  // Thumbnail serving with subdirectory support
  app.get("/api/thumbnails/:type/*", async (req, res) => {
    const { type } = req.params;
    const filename = req.params[0];
    if (type !== 'downloads' && type !== 'uploads' && type !== 'videos') {
      return res.status(400).send('Invalid type');
    }

    if (type === 'videos') {
      let thumbPath = path.join(videoThumbDir, filename);
      // If not in root, try searching in subdirectories (UserId subdirs)
      if (!fs.existsSync(thumbPath)) {
          try {
              const subdirs = fs.readdirSync(videoThumbDir);
              for (const sub of subdirs) {
                  const subPath = path.join(videoThumbDir, sub, filename);
                  if (fs.existsSync(subPath)) {
                      thumbPath = subPath;
                      break;
                  }
              }
          } catch(e) {}
      }

      if (fs.existsSync(thumbPath)) {
        return res.sendFile(thumbPath);
      } else {
        return res.status(404).send('Thumbnail not found');
      }
    }

    const sourceDir = type === 'downloads' ? downloadDir : uploadsDir;
    const thumbDir = type === 'downloads' ? thumbDownloadsDir : thumbUploadsDir;

    let sourcePath = path.join(sourceDir, filename);
    let thumbPath = path.join(thumbDir, filename);

    if (!fs.existsSync(sourcePath)) {
      // Fallback for historical bug where admin files were saved in root instead of user dir
      const fallbackSourcePath = path.join(sourceDir, path.basename(filename));
      if (fs.existsSync(fallbackSourcePath)) {
        sourcePath = fallbackSourcePath;
        thumbPath = path.join(thumbDir, path.basename(filename));
      } else {
        return res.status(404).send('Image not found');
      }
    }

    if (fs.existsSync(thumbPath)) {
      return res.sendFile(thumbPath);
    }

    try {
      const thumbDirname = path.dirname(thumbPath);
      if (!fs.existsSync(thumbDirname)) {
        fs.mkdirSync(thumbDirname, { recursive: true });
      }
      
      await sharp(sourcePath)
        .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toFile(thumbPath);
      res.sendFile(thumbPath);
    } catch (error) {
      console.error('Thumbnail generation failed:', error);
      // Fallback to original if sharp fails
      res.sendFile(sourcePath);
    }
  });

  // API to save a file to gallery (downloads folder)
  app.post("/api/gallery/save", requireAuth, (req: any, res) => {
    const user = req.session.user;
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: "URL is required" });

    console.log(`[GallerySave] Request to save: ${url.substring(0, 50)}...`);

    try {
      const userDownloadDir = path.join(downloadDir, user.id.toString());
      if (!fs.existsSync(userDownloadDir)) fs.mkdirSync(userDownloadDir, { recursive: true });

      if (url.startsWith('data:image')) {
        // Handle base64
        const matches = url.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
        if (matches) {
          const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
          const base64Data = matches[2];
          const filename = `saved_${Date.now()}_${Math.floor(Math.random()*1000)}.${ext}`;
          const destPath = path.join(userDownloadDir, filename);
          fs.writeFileSync(destPath, base64Data, 'base64');
          
          const relativePath = path.join(user.id.toString(), filename).replace(/\\/g, '/');
          db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path) VALUES (?, ?, ?)').run(user.id, 'image', relativePath);

          return res.json({ status: "ok", filename, url: `/downloads/${relativePath}` });
        }
        return res.status(400).json({ error: "Invalid base64 format" });
      }

      const filename = path.basename(url);
      let sourcePath = '';
      
      if (url.startsWith('/uploads/')) {
        // Handle user-specific uploads
        const uploadFilename = path.basename(url);
        sourcePath = path.join(uploadsDir, user.role === 'admin' ? '' : user.id.toString(), uploadFilename);
        if (!fs.existsSync(sourcePath)) {
            // Try root uploads just in case
            sourcePath = path.join(uploadsDir, uploadFilename);
        }
      } else if (url.startsWith('/downloads/')) {
        const downloadFilename = path.basename(url);
        sourcePath = path.join(downloadDir, user.role === 'admin' ? '' : user.id.toString(), downloadFilename);
        if (!fs.existsSync(sourcePath)) {
            sourcePath = path.join(downloadDir, downloadFilename);
        }
      } else {
        sourcePath = path.join(uploadsDir, filename);
        if (!fs.existsSync(sourcePath)) {
          sourcePath = path.join(downloadDir, filename);
        }
      }

      if (!fs.existsSync(sourcePath)) {
        return res.status(404).json({ error: "Source file not found" });
      }

      const newFilename = `saved_${Date.now()}_${filename}`;
      const destPath = path.join(userDownloadDir, newFilename);
      fs.copyFileSync(sourcePath, destPath);
      
      const relativePath = path.join(user.id.toString(), newFilename).replace(/\\/g, '/');
      db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path) VALUES (?, ?, ?)').run(user.id, 'image', relativePath);

      res.json({ status: "ok", filename: newFilename, url: `/downloads/${relativePath}` });
    } catch (e) {
      console.error('[GallerySave] Failed to save to gallery', e);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // API to save generation request
  app.post("/api/execute", requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const { tasks } = req.body;
    if (!Array.isArray(tasks) || tasks.length === 0) {
      return res.status(400).json({ error: "No tasks provided" });
    }

    const effectiveTarget: 'local' | 'server' =
      user.role === 'admin' && req.body.executionTarget === 'server' ? 'server' : 'local';

    let resolvedWorkerId: string | null = null;
    if (effectiveTarget === 'local') {
      const requestedWorkerId = typeof req.body.targetWorkerId === 'string' ? req.body.targetWorkerId.trim() : '';
      if (requestedWorkerId && requestedWorkerId !== 'local-server-id') {
        const w = db.prepare('SELECT id FROM workers WHERE id = ?').get(requestedWorkerId) as { id: string } | undefined;
        if (w) resolvedWorkerId = w.id;
      }
      if (!resolvedWorkerId) {
        const currentUser = db.prepare('SELECT bound_worker_id FROM users WHERE id = ?').get(user.id) as { bound_worker_id?: string } | undefined;
        if (currentUser?.bound_worker_id && currentUser.bound_worker_id !== 'local-server-id') {
          resolvedWorkerId = currentUser.bound_worker_id;
        }
      }
      if (!resolvedWorkerId) {
        return res.status(409).json({
          error: user.role === 'admin'
            ? '未检测到本机客户端连接，请先启动本机客户端，或切换为「服务器」执行。'
            : '未检测到本机客户端连接，请先在本机启动客户端后重试。'
        });
      }
    }
    
    // Process base64 images and save them as files in user-specific upload directory
    const userUploadsDir = path.join(getUserStoragePath(req, uploadsDir));
    if (!fs.existsSync(userUploadsDir)) fs.mkdirSync(userUploadsDir, { recursive: true });

    tasks.forEach((task: any) => {
      if (task.images && Array.isArray(task.images)) {
        task.images = task.images.map((img: string) => {
          if (img.startsWith('data:image')) {
            const matches = img.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
            if (matches) {
              const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
              const base64Data = matches[2];
              const filename = `ref_${Date.now()}_${Math.floor(Math.random()*10000)}.${ext}`;
              const relativePath = path.join(user.id.toString(), filename);
              fs.writeFileSync(path.join(userUploadsDir, filename), base64Data, 'base64');
              
              // Register upload in assets table
              try {
                db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path) VALUES (?, ?, ?)').run(user.id, 'upload', `uploads/${relativePath}`);
              } catch(e) {}

              return `/uploads/${user.id}/${filename}`;
            }
          }
          return img;
        });
      }
    });

    // Split batch submission into independent task records (one DB record per task)
    const userTaskDir = path.join(getUserStoragePath(req, taskDir));
    if (!fs.existsSync(userTaskDir)) fs.mkdirSync(userTaskDir, { recursive: true });

    const baseTs = Date.now();
    const insertTaskStmt = db.prepare('INSERT INTO tasks (id, user_id, type, data, status) VALUES (?, ?, ?, ?, ?)');
    const createdJobIds: string[] = [];

    const insertBatch = db.transaction((items: any[]) => {
      items.forEach((singleTask, idx) => {
        const jobId = `task_${user.id}_${baseTs + idx}_${String(idx).padStart(2, '0')}`;
        const taskData = {
          ...req.body,
          tasks: [singleTask],
          userId: user.id,
          id: jobId,
          executionTarget: effectiveTarget,
          targetWorkerId: resolvedWorkerId
        };
        insertTaskStmt.run(
          jobId,
          user.id,
          'image',
          JSON.stringify(taskData),
          'pending'
        );
        createdJobIds.push(jobId);
      });
    });

    insertBatch(tasks);

    dispatcherService.poke();

    const firstJobId = createdJobIds[0];
    res.json({
      status: "ok",
      message: "Tasks queued",
      filename: `${firstJobId}.json`,
      jobId: firstJobId,
      jobIds: createdJobIds,
      count: createdJobIds.length
    });
  });

  // API to submit AI Video (Google Flow) generation request
  app.post("/api/ai-video/execute", requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const { tasks } = req.body;

    if (!Array.isArray(tasks) || tasks.length === 0) {
      return res.status(400).json({ error: "No tasks provided" });
    }

    const rawTarget = req.body.executionTarget;
    const effectiveTarget: 'pool' | 'local' | 'server' =
      rawTarget === 'server' && user.role === 'admin'
        ? 'server'
        : rawTarget === 'local'
          ? 'local'
          : 'pool';

    let resolvedWorkerId: string | null = null;
    let resolvedPoolGroup = 'default';

    if (effectiveTarget === 'pool') {
      const userRow = db.prepare('SELECT pool_group FROM users WHERE id = ?').get(user.id) as { pool_group?: string } | undefined;
      resolvedPoolGroup =
        user.role === 'admin' && typeof req.body.poolGroup === 'string' && req.body.poolGroup.trim()
          ? sanitizePoolGroup(req.body.poolGroup, true)
          : sanitizePoolGroup(userRow?.pool_group || 'default', true);

      const summary = dispatcherService.getPoolSummary(resolvedPoolGroup, false);
      if (summary.healthyNodes === 0 && (summary.recoverableNodes || 0) === 0) {
        return res.status(409).json({
          error: summary.totalNodes === 0
            ? `当前号池分组「${resolvedPoolGroup === 'all' ? '全部' : resolvedPoolGroup}」尚未接入虚拟机节点，请联系管理员在号池监控中配置，或切换为「本机执行」。`
            : `当前号池分组「${resolvedPoolGroup === 'all' ? '全部' : resolvedPoolGroup}」暂无健康的在线节点（在线 ${summary.onlineNodes}/${summary.totalNodes}，告警 ${summary.alertNodes}），请稍候或联系管理员检查。`
        });
      }
    } else if (effectiveTarget === 'local') {
      const requestedWorkerId = typeof req.body.targetWorkerId === 'string' ? req.body.targetWorkerId.trim() : '';
      if (requestedWorkerId && requestedWorkerId !== 'local-server-id') {
        const w = db.prepare('SELECT id FROM workers WHERE id = ?').get(requestedWorkerId) as { id: string } | undefined;
        if (w) resolvedWorkerId = w.id;
      }
      if (!resolvedWorkerId) {
        const currentUser = db.prepare('SELECT bound_worker_id FROM users WHERE id = ?').get(user.id) as { bound_worker_id?: string } | undefined;
        if (currentUser?.bound_worker_id && currentUser.bound_worker_id !== 'local-server-id') {
          resolvedWorkerId = currentUser.bound_worker_id;
        }
      }
      if (!resolvedWorkerId) {
        return res.status(409).json({
          error: user.role === 'admin'
            ? '未检测到本机客户端连接，请先启动本机客户端，或切换为「号池自动调度」/「服务器」执行。'
            : '未检测到本机客户端连接，建议切换为「号池自动调度」，或先在本机启动客户端后重试。'
        });
      }
    }

    const userUploadsDir = path.join(getUserStoragePath(req, uploadsDir));
    if (!fs.existsSync(userUploadsDir)) fs.mkdirSync(userUploadsDir, { recursive: true });

    tasks.forEach((task: any) => {
      if (task.mediaType === 'image') {
        task.mediaType = 'image';
        task.aspectRatio = getFlowImageAspectRatio(task.aspectRatio);
        task.thinkingLevel = getFlowImageThinkingLevel(task.thinkingLevel);
        task.imageDownloadResolution = getFlowImageDownloadResolution(task.imageDownloadResolution);
        task.count = normalizeFlowImageOutputCount(task.count);
      } else {
        task.mediaType = 'video';
        task.downloadResolution = getFlowDownloadResolution(task.downloadResolution);
      }
      if (task.images && Array.isArray(task.images)) {
        task.images = task.images.map((img: string) => {
          if (img.startsWith('data:image')) {
            const matches = img.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
            if (matches) {
              const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
              const base64Data = matches[2];
              const filename = `ref_aivid_${Date.now()}_${Math.floor(Math.random() * 10000)}.${ext}`;
              const relativePath = path.join(user.id.toString(), filename);
              fs.writeFileSync(path.join(userUploadsDir, filename), base64Data, 'base64');

              try {
                db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path) VALUES (?, ?, ?)').run(
                  user.id,
                  'upload',
                  `uploads/${relativePath}`
                );
              } catch (e) {}

              return `/uploads/${user.id}/${filename}`;
            }
          }
          return img;
        });
      }
    });

    const flowConcurrency = normalizeFlowConcurrency(req.body.flowConcurrency);

    const userAiVideoTaskDir = path.join(getUserStoragePath(req, aiVideoTaskDir));
    if (!fs.existsSync(userAiVideoTaskDir)) fs.mkdirSync(userAiVideoTaskDir, { recursive: true });

    // Split batch submission into independent task records so each item has its own card, progress, and pool dispatch
    const baseTs = Date.now();
    const insertAiVideoStmt = db.prepare('INSERT INTO tasks (id, user_id, type, data, status) VALUES (?, ?, ?, ?, ?)');
    const createdJobIds: string[] = [];

    const insertAiVideoBatch = db.transaction((items: any[]) => {
      items.forEach((singleTask, idx) => {
        const jobId = `task_aivideo_${user.id}_${baseTs + idx}_${String(idx).padStart(2, '0')}`;
        const taskData = {
          ...req.body,
          tasks: [singleTask],
          userId: user.id,
          id: jobId,
          executionTarget: effectiveTarget,
          poolGroup: effectiveTarget === 'pool' ? resolvedPoolGroup : undefined,
          targetWorkerId: resolvedWorkerId,
          flowConcurrency
        };
        insertAiVideoStmt.run(
          jobId,
          user.id,
          'ai_video',
          JSON.stringify(taskData),
          'pending'
        );
        createdJobIds.push(jobId);
      });
    });

    insertAiVideoBatch(tasks);

    dispatcherService.poke();

    const firstJobId = createdJobIds[0];
    res.json({
      status: "ok",
      message: "AI Video tasks queued",
      filename: `${firstJobId}.json`,
      jobId: firstJobId,
      jobIds: createdJobIds,
      count: createdJobIds.length
    });
  });

  // API route to get AI Video jobs
  app.get("/api/ai-video/jobs", requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;

    let query = `
      SELECT tasks.*, users.username, users.bound_worker_id, workers.name as worker_name
      FROM tasks
      LEFT JOIN users ON tasks.user_id = users.id
      LEFT JOIN workers ON tasks.worker_id = workers.id
      WHERE tasks.type = ?
    `;
    const params: any[] = ['ai_video'];

    if (user.role !== 'admin') {
      query += ' AND tasks.user_id = ?';
      params.push(user.id);
    }

    query += ' ORDER BY datetime(tasks.created_at) DESC, tasks.id DESC LIMIT 100';

    try {
      const rows = db.prepare(query).all(...params) as any[];
      const jobs = rows.map(row => {
        const data = JSON.parse(row.data);
        const progressInfo = aiVideoJobProgress.get(row.id) as any;

        let failoverLog: any[] = [];
        try {
          const parsed = JSON.parse(row.failover_log || '[]');
          if (Array.isArray(parsed)) failoverLog = parsed;
        } catch {}

        let progress = row.progress;
        let statusMessage = row.error || '';
        let currentStatus = row.status;
        if (row.status === 'pending') {
          if (data.executionTarget === 'pool') {
            if (!statusMessage) {
              statusMessage = '已进入号池调度队列，等待空闲虚拟机节点接单...';
            }
          } else if (data.executionTarget === 'server') {
            statusMessage = '等待服务器并发槽位空闲执行...';
          } else {
            const targetWId = data.targetWorkerId || (row.bound_worker_id && row.bound_worker_id !== 'local-server-id' ? row.bound_worker_id : '');
            if (targetWId) {
              const supported = dispatcherService.getWorkerSupportedFlowConcurrency(targetWId);
              if (supported === 1 && normalizeFlowConcurrency(data.flowConcurrency) > 1) {
                statusMessage = '本机客户端为旧版（仅串行），请重启客户端脚本自动升级以开启 2～3 并发...';
              } else {
                statusMessage = '等待本机客户端并发槽位空闲执行...';
              }
            }
          }
        }

        if (progressInfo) {
          currentStatus = progressInfo.status;
          if (progressInfo.total !== undefined && progressInfo.completed !== undefined) {
            progress = progressInfo.total > 0 ? Math.round((progressInfo.completed / progressInfo.total) * 100) : 0;
            statusMessage = progressInfo.message || '';
          }
        }

        const jobTasks = data.tasks || (Array.isArray(data) ? data : []);
        const resultFiles: string[] = JSON.parse(row.result_files || '[]');
        let firstVideoFile: string | null = null;
        for (const t of jobTasks) {
          if (Array.isArray(t?.downloadedFiles)) {
            const match = t.downloadedFiles.find((f: any) => typeof f === 'string' && f && !VIDEO_IMAGE_EXT_RE.test(f));
            if (match) {
              firstVideoFile = match;
              break;
            }
          }
        }
        if (!firstVideoFile) {
          firstVideoFile = resultFiles.find((f) => typeof f === 'string' && f && !VIDEO_IMAGE_EXT_RE.test(f)) || null;
        }
        const videoDuration = firstVideoFile ? getVideoDurationSecCached(firstVideoFile, row.user_id) : null;

        return {
          id: row.id,
          userId: row.user_id,
          username: row.username,
          status: currentStatus,
          progress: progress,
          statusMessage: statusMessage,
          workerId: row.worker_id || null,
          workerName: row.worker_name || (data.executionTarget === 'server' ? '主服务器' : null),
          executionTarget: data.executionTarget || 'local',
          poolGroup: data.poolGroup || 'default',
          failoverLog,
          timestamp: new Date(row.created_at.endsWith('Z') ? row.created_at : row.created_at.replace(' ', 'T') + 'Z').getTime(),
          tasks: jobTasks,
          resultFiles,
          ...(videoDuration !== null ? { videoDuration } : {})
        };
      });
      res.json(jobs);
    } catch (e) {
      console.error('Failed to get AI video jobs from DB', e);
      res.status(500).json({ error: 'Database error' });
    }
  });

  // API route for browser to send debug info
  app.post("/api/debug", (req, res) => {
    if (req.body && req.body.message) {
      handleBrowserDebug(req.body.message);
    }
    res.json({ status: "ok" });
  });

  // API route to get jobs (pending, running, completed)
  app.get("/api/jobs", requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    
    let query = 'SELECT tasks.*, users.username FROM tasks LEFT JOIN users ON tasks.user_id = users.id WHERE tasks.type = ?';
    let params: any[] = ['image'];

    if (user.role !== 'admin') {
      query += ' AND tasks.user_id = ?';
      params.push(user.id);
    }

    query += ' ORDER BY datetime(tasks.created_at) DESC, tasks.id DESC LIMIT 100';

    try {
      const rows = db.prepare(query).all(...params) as any[];
      const jobs = rows.map(row => {
        const data = JSON.parse(row.data);
        let progressInfo = jobProgress.get(row.id) as any;
        if (row.type === 'video' && !progressInfo) {
          progressInfo = videoJobProgress.get(row.id);
        }

        let progress = row.progress;
        let statusMessage = '';
        let currentStatus = row.status;

        if (progressInfo) {
          currentStatus = progressInfo.status;
          if (progressInfo.total !== undefined && progressInfo.completed !== undefined) {
            // Image/Batch automation progress
            progress = progressInfo.total > 0 ? Math.round((progressInfo.completed / progressInfo.total) * 100) : 0;
            statusMessage = progressInfo.message || '';
          } else if (progressInfo.progress !== undefined) {
            // Video rendering progress
            progress = progressInfo.progress;
            statusMessage = progressInfo.error || '';
          }
        }
        
        return {
          id: row.id,
          userId: row.user_id,
          username: row.username,
          status: currentStatus,
          progress: progress,
          statusMessage: statusMessage,
          timestamp: new Date(row.created_at.endsWith('Z') ? row.created_at : row.created_at.replace(' ', 'T') + 'Z').getTime(),
          tasks: data.tasks || (Array.isArray(data) ? data : []),
          resultFiles: JSON.parse(row.result_files || '[]')
        };
      });
      res.json(jobs);
    } catch (e) {
      console.error('Failed to get jobs from DB', e);
      res.status(500).json({ error: 'Database error' });
    }
  });

  // API route to batch delete jobs
  app.post("/api/jobs/delete", requireAuth, checkAccess, (req: any, res) => {
    const { filenames } = req.body;
    if (!Array.isArray(filenames)) return res.status(400).json({error: 'Invalid request'});
    
    for (const file of filenames) {
      const jobId = file.replace('.json', '');
      const task = db.prepare('SELECT user_id FROM tasks WHERE id = ?').get(jobId) as { user_id: number } | undefined;
      if (!task || (req.session.user.role !== 'admin' && task.user_id !== req.session.user.id)) continue;
      
      // Notify dispatcher if it was running on a worker
      dispatcherService.cancelTask(jobId);

      // Delete from DB
      try {
        db.prepare('DELETE FROM tasks WHERE id = ?').run(jobId);
      } catch(e) {}

      // Helper to find file in root or subdirs
      const findAndDelete = (baseDir: string, targetFile: string) => {
          // If the job is running, signal cancellation
          if (jobProgress.has(jobId)) {
            cancelledJobs.add(jobId);
          }
          if (videoJobProgress.has(jobId)) {
            cancelledVideoJobs.add(jobId);
          }
          if (aiVideoJobProgress.has(jobId)) {
            cancelledAiVideoJobs.add(jobId);
          }

          const rootPath = path.join(baseDir, targetFile);
          const rootPaused = rootPath + '.paused';
          if (fs.existsSync(rootPath)) fs.unlinkSync(rootPath);
          if (fs.existsSync(rootPaused)) fs.unlinkSync(rootPaused);

          // Scan subdirs
          try {
              const items = fs.readdirSync(baseDir);
              for (const item of items) {
                  const subPath = path.join(baseDir, item);
                  if (fs.statSync(subPath).isDirectory()) {
                      const f = path.join(subPath, targetFile);
                      const p = f + '.paused';
                      if (fs.existsSync(f)) fs.unlinkSync(f);
                      if (fs.existsSync(p)) fs.unlinkSync(p);
                  }
              }
          } catch(e) {}
          return true;
      };

      findAndDelete(historyDir, file);
      findAndDelete(videoHistoryDir, file);
      findAndDelete(aiVideoHistoryDir, file);
      findAndDelete(taskDir, file);
      findAndDelete(videoTaskDir, file);
      findAndDelete(aiVideoTaskDir, file);
    }

    // 任务删除后立即触发调度器，检查是否有排队的任务可以开始
    dispatcherService.poke();

    res.json({ success: true });
  });

  // Batch action (pause, delete)
  app.post("/api/jobs/batch-action", requireAuth, checkAccess, (req: any, res) => {
    const { taskIds, action } = req.body;
    if (!Array.isArray(taskIds) || !['pause', 'pause_delete', 'delete'].includes(action)) {
      return res.status(400).json({ error: 'Invalid request' });
    }

    try {
      const renameFile = (id: string, taskType: string, pause: boolean) => {
          const baseName = taskType === 'video' ? 'task_video' : (taskType === 'ai_video' ? 'task_ai_video' : 'task');
          const historyBase = taskType === 'video' ? 'task_video/history' : (taskType === 'ai_video' ? 'task_ai_video/history' : 'task/history');
          const filename = `${id}.json`;
          
          // Helper to rename if exists
          const doRename = (dir: string) => {
              const fullPath = path.join(process.cwd(), dir, filename);
              const pausedPath = fullPath + '.paused';
              if (pause) {
                  if (fs.existsSync(fullPath)) fs.renameSync(fullPath, pausedPath);
              } else {
                  // resume (not requested yet but good to know)
                  if (fs.existsSync(pausedPath)) fs.renameSync(pausedPath, fullPath);
              }
          };

          doRename(baseName);
          doRename(historyBase);
          // Also check user subdirs if any
          const searchDirs = [path.join(process.cwd(), baseName), path.join(process.cwd(), historyBase)];
          searchDirs.forEach(sd => {
              if (fs.existsSync(sd)) {
                  fs.readdirSync(sd).forEach(sub => {
                      const subPath = path.join(sd, sub);
                      if (fs.statSync(subPath).isDirectory()) {
                          const f = path.join(subPath, filename);
                          const p = f + '.paused';
                          if (pause && fs.existsSync(f)) fs.renameSync(f, p);
                          else if (!pause && fs.existsSync(p)) fs.renameSync(p, f);
                      }
                  });
              }
          });
      };

      const removeTaskFiles = (id: string, taskType: string) => {
          const baseName = taskType === 'video' ? 'task_video' : (taskType === 'ai_video' ? 'task_ai_video' : 'task');
          const historyBase = taskType === 'video' ? 'task_video/history' : (taskType === 'ai_video' ? 'task_ai_video/history' : 'task/history');
          const filename = `${id}.json`;

          const doRemove = (dir: string) => {
              const fullPath = path.join(dir, filename);
              const pausedPath = fullPath + '.paused';
              try { if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath); } catch {}
              try { if (fs.existsSync(pausedPath)) fs.unlinkSync(pausedPath); } catch {}
          };

          const searchDirs = [path.join(process.cwd(), baseName), path.join(process.cwd(), historyBase)];
          searchDirs.forEach(sd => {
              doRemove(sd);
              if (fs.existsSync(sd)) {
                  fs.readdirSync(sd).forEach(sub => {
                      const subPath = path.join(sd, sub);
                      try {
                          if (fs.statSync(subPath).isDirectory()) {
                              doRemove(subPath);
                          }
                      } catch {}
                  });
              }
          });
      };

      for (const id of taskIds) {
        if (typeof id !== 'string') continue;
        const task = db.prepare('SELECT type, worker_id, user_id FROM tasks WHERE id = ?').get(id) as any;
        if (!task || (req.session.user.role !== 'admin' && task.user_id !== req.session.user.id)) continue;
        const remoteAiVideo = task.type === 'ai_video' && task.worker_id && task.worker_id !== 'local-server-id';
        if (action === 'pause' || action === 'pause_delete') {
            db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('paused', id);
            dispatcherService.cancelTask(id);
            cancelledJobs.add(id);
            cancelledVideoJobs.add(id);
            if (!remoteAiVideo) {
                cancelledAiVideoJobs.add(id);
                clearServerAiVideoDispatched(id);
            }
            if (action === 'pause') {
                renameFile(id, task.type, true);
            } else {
                removeTaskFiles(id, task.type);
            }

            // Release worker
            if (task.worker_id && !remoteAiVideo) {
               const otherRunning = db.prepare('SELECT COUNT(*) as count FROM tasks WHERE worker_id = ? AND status = ? AND id != ?').get(task.worker_id, 'running', id) as any;
               if (!otherRunning || otherRunning.count === 0) {
                   db.prepare('UPDATE workers SET status = ? WHERE id = ?').run('idle', task.worker_id);
               }
            }
        }

        if (action === 'delete' || action === 'pause_delete') {
            if (action === 'delete') {
                dispatcherService.cancelTask(id);
                cancelledJobs.add(id);
                cancelledVideoJobs.add(id);
                if (!remoteAiVideo) {
                    cancelledAiVideoJobs.add(id);
                    clearServerAiVideoDispatched(id);
                }
                removeTaskFiles(id, task.type);
            }
            db.prepare('DELETE FROM tasks WHERE id = ?').run(id);

            // Release worker
            if (task.worker_id && !remoteAiVideo) {
               const otherRunning = db.prepare('SELECT COUNT(*) as count FROM tasks WHERE worker_id = ? AND status = ? AND id != ?').get(task.worker_id, 'running', id) as any;
               if (!otherRunning || otherRunning.count === 0) {
                   db.prepare('UPDATE workers SET status = ? WHERE id = ?').run('idle', task.worker_id);
               }
            }
        }
      }

      // 任务状态刷新（暂停/删除）后立即触发调度器，让排队的任务顶替位置
      dispatcherService.poke();

      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  const dataDir = path.join(__dirname, "data");
  const configPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  const resolveTemplateType = (typeParam: unknown): 'image' | 'ai_video' =>
    String(typeParam || '').trim() === 'ai_video' ? 'ai_video' : 'image';

  const resolveTemplateScope = (scopeParam: unknown): 'personal' | 'system' =>
    String(scopeParam || '').trim() === 'system' ? 'system' : 'personal';

  const isSafeAppMediaUrl = (rawUrl: unknown): rawUrl is string => {
    if (typeof rawUrl !== 'string') return false;
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 600) return false;
    if (trimmed.includes('..') || trimmed.includes('\\') || /[\r\n\0]/.test(trimmed)) return false;
    return (
      trimmed.startsWith('/uploads/') ||
      trimmed.startsWith('/downloads/') ||
      trimmed.startsWith('/api/thumbnails/')
    );
  };

  interface SanitizedPromptMedia {
    id: string;
    kind: 'image' | 'video';
    url: string;
    thumbnailUrl?: string;
    role: 'example' | 'reference';
  }

  const sanitizePromptMedia = (rawMedia: unknown): SanitizedPromptMedia[] => {
    if (!Array.isArray(rawMedia)) return [];
    const result: SanitizedPromptMedia[] = [];
    const seenUrls = new Set<string>();
    for (let i = 0; i < Math.min(rawMedia.length, 20); i++) {
      const item = rawMedia[i];
      if (!item || typeof item !== 'object') continue;
      if (!isSafeAppMediaUrl(item.url)) continue;
      const cleanUrl = item.url.trim();
      if (seenUrls.has(cleanUrl)) continue;
      seenUrls.add(cleanUrl);
      const kind: 'image' | 'video' = item.kind === 'video' ? 'video' : 'image';
      const role: 'example' | 'reference' = item.role === 'reference' ? 'reference' : 'example';
      const id = typeof item.id === 'string' && item.id.trim()
        ? item.id.trim().slice(0, 80)
        : `m_${Date.now()}_${i}`;
      const sanitizedItem: SanitizedPromptMedia = { id, kind, url: cleanUrl, role };
      if (isSafeAppMediaUrl(item.thumbnailUrl)) {
        sanitizedItem.thumbnailUrl = item.thumbnailUrl.trim();
      }
      result.push(sanitizedItem);
    }
    return result;
  };

  const parseMediaJson = (raw: unknown): SanitizedPromptMedia[] => {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      return sanitizePromptMedia(JSON.parse(raw));
    } catch {
      return [];
    }
  };

  const formatTemplateRow = (row: any, scope: 'personal' | 'system') => ({
    id: String(row.id),
    type: resolveTemplateType(row.type),
    name: String(row.name || ''),
    prompt: String(row.prompt || ''),
    media: parseMediaJson(row.media_json),
    scope,
    isSystem: scope === 'system',
    updatedAt: row.updated_at || row.created_at || undefined,
  });

  // Prompt Library API: returns authenticated user's personal templates + global system default templates
  app.get('/api/templates', requireAuth, (req: any, res) => {
    try {
      const userId = Number(req.session.user?.id);
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const rawType = String(req.query.type || '').trim();
      const loadAllTypes = rawType === 'all';
      const templateType = resolveTemplateType(rawType);

      const personalRows = loadAllTypes
        ? db.prepare(
            'SELECT id, type, name, prompt, media_json, created_at, updated_at FROM prompt_templates WHERE user_id = ? ORDER BY updated_at DESC, sort_order ASC, rowid DESC'
          ).all(userId)
        : db.prepare(
            'SELECT id, type, name, prompt, media_json, created_at, updated_at FROM prompt_templates WHERE user_id = ? AND type = ? ORDER BY updated_at DESC, sort_order ASC, rowid DESC'
          ).all(userId, templateType);

      const systemRows = loadAllTypes
        ? db.prepare(
            'SELECT id, type, name, prompt, media_json, created_at, updated_at FROM system_prompt_templates ORDER BY updated_at DESC, sort_order ASC, rowid DESC'
          ).all()
        : db.prepare(
            'SELECT id, type, name, prompt, media_json, created_at, updated_at FROM system_prompt_templates WHERE type = ? ORDER BY updated_at DESC, sort_order ASC, rowid DESC'
          ).all(templateType);

      const personal = (personalRows as any[]).map((r) => formatTemplateRow(r, 'personal'));
      const system = (systemRows as any[]).map((r) => formatTemplateRow(r, 'system'));
      res.json([...personal, ...system]);
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Failed to load templates' });
    }
  });

  // Upsert a single prompt template (personal for any logged-in user; system strictly for admins)
  app.post('/api/templates/item', requireAuth, (req: any, res) => {
    try {
      const sessionUser = req.session.user;
      const userId = Number(sessionUser?.id);
      const isAdmin = sessionUser?.role === 'admin';
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const body = req.body || {};
      const targetScope = resolveTemplateScope(body.scope);
      const previousScope = body.previousScope ? resolveTemplateScope(body.previousScope) : targetScope;
      const targetType = resolveTemplateType(body.type);
      const previousType = body.previousType ? resolveTemplateType(body.previousType) : targetType;

      if ((targetScope === 'system' || previousScope === 'system') && !isAdmin) {
        return res.status(403).json({ error: '仅管理员可维护系统默认提示词库' });
      }

      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim().slice(0, 20000) : '';
      if (!name || !prompt) {
        return res.status(400).json({ error: '提示词名称和内容不能为空' });
      }

      const id = typeof body.id === 'string' && body.id.trim()
        ? body.id.trim().slice(0, 100)
        : `tpl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const media = sanitizePromptMedia(body.media);
      const mediaJson = JSON.stringify(media);

      const upsertTx = db.transaction(() => {
        if (body.id && (previousScope !== targetScope || previousType !== targetType)) {
          if (previousScope === 'system') {
            db.prepare('DELETE FROM system_prompt_templates WHERE type = ? AND id = ?').run(previousType, id);
          } else {
            db.prepare('DELETE FROM prompt_templates WHERE user_id = ? AND type = ? AND id = ?').run(userId, previousType, id);
          }
        }

        if (targetScope === 'system') {
          db.prepare(`
            INSERT INTO system_prompt_templates (id, type, name, prompt, media_json, created_by, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(type, id) DO UPDATE SET
              name = excluded.name,
              prompt = excluded.prompt,
              media_json = excluded.media_json,
              updated_at = CURRENT_TIMESTAMP
          `).run(id, targetType, name, prompt, mediaJson, userId);
        } else {
          db.prepare(`
            INSERT INTO prompt_templates (id, user_id, type, name, prompt, media_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(user_id, type, id) DO UPDATE SET
              name = excluded.name,
              prompt = excluded.prompt,
              media_json = excluded.media_json,
              updated_at = CURRENT_TIMESTAMP
          `).run(id, userId, targetType, name, prompt, mediaJson);
        }
      });

      upsertTx();

      const savedRow = targetScope === 'system'
        ? db.prepare('SELECT id, type, name, prompt, media_json, created_at, updated_at FROM system_prompt_templates WHERE type = ? AND id = ?').get(targetType, id)
        : db.prepare('SELECT id, type, name, prompt, media_json, created_at, updated_at FROM prompt_templates WHERE user_id = ? AND type = ? AND id = ?').get(userId, targetType, id);

      res.json({ success: true, template: formatTemplateRow(savedRow, targetScope) });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Failed to save prompt template' });
    }
  });

  // Delete a single prompt template (personal by owner; system strictly by admin)
  app.delete('/api/templates/item/:id', requireAuth, (req: any, res) => {
    try {
      const sessionUser = req.session.user;
      const userId = Number(sessionUser?.id);
      const isAdmin = sessionUser?.role === 'admin';
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const id = String(req.params.id || '').trim().slice(0, 100);
      if (!id) {
        return res.status(400).json({ error: 'Invalid template id' });
      }
      const scope = resolveTemplateScope(req.query.scope);
      const templateType = resolveTemplateType(req.query.type);

      if (scope === 'system') {
        if (!isAdmin) {
          return res.status(403).json({ error: '仅管理员可删除系统默认提示词' });
        }
        db.prepare('DELETE FROM system_prompt_templates WHERE type = ? AND id = ?').run(templateType, id);
      } else {
        db.prepare('DELETE FROM prompt_templates WHERE user_id = ? AND type = ? AND id = ?').run(userId, templateType, id);
      }
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Failed to delete prompt template' });
    }
  });

  // Upload example image or video for a prompt template
  app.post('/api/templates/upload-media', requireAuth, express.json({ limit: '150mb' }), (req: any, res) => {
    try {
      const sessionUser = req.session.user;
      const userId = Number(sessionUser?.id);
      const isAdmin = sessionUser?.role === 'admin';
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const scope = resolveTemplateScope(req.body?.scope);
      if (scope === 'system' && !isAdmin) {
        return res.status(403).json({ error: '仅管理员可上传系统默认库素材' });
      }

      const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : '';
      const match = dataUrl.match(/^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/);
      if (!match) {
        return res.status(400).json({ error: '无效的文件格式，请上传图片或视频文件' });
      }

      const mime = match[1].toLowerCase();
      const mimeToExt: Record<string, { ext: string; kind: 'image' | 'video'; maxBytes: number }> = {
        'image/jpeg': { ext: '.jpg', kind: 'image', maxBytes: 20 * 1024 * 1024 },
        'image/jpg': { ext: '.jpg', kind: 'image', maxBytes: 20 * 1024 * 1024 },
        'image/png': { ext: '.png', kind: 'image', maxBytes: 20 * 1024 * 1024 },
        'image/webp': { ext: '.webp', kind: 'image', maxBytes: 20 * 1024 * 1024 },
        'image/gif': { ext: '.gif', kind: 'image', maxBytes: 20 * 1024 * 1024 },
        'video/mp4': { ext: '.mp4', kind: 'video', maxBytes: 100 * 1024 * 1024 },
        'video/webm': { ext: '.webm', kind: 'video', maxBytes: 100 * 1024 * 1024 },
        'video/quicktime': { ext: '.mov', kind: 'video', maxBytes: 100 * 1024 * 1024 },
      };

      const spec = mimeToExt[mime];
      if (!spec) {
        return res.status(400).json({ error: '仅支持 JPG/PNG/WebP/GIF 图片或 MP4/WebM/MOV 视频' });
      }

      const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
      if (buffer.length === 0 || buffer.length > spec.maxBytes) {
        const limitMb = Math.round(spec.maxBytes / (1024 * 1024));
        return res.status(400).json({ error: `文件大小超出限制（上限 ${limitMb}MB）` });
      }

      const promptExamplesRoot = path.resolve(uploadsDir, 'prompt_examples');
      const scopeFolder = scope === 'system' ? 'system' : `user_${userId}`;
      const targetDir = path.resolve(promptExamplesRoot, scopeFolder);
      if (!targetDir.startsWith(promptExamplesRoot + path.sep)) {
        return res.status(400).json({ error: 'Invalid upload directory' });
      }
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }

      const fileName = `${spec.kind}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${spec.ext}`;
      const resolvedFilePath = path.resolve(targetDir, fileName);
      if (!resolvedFilePath.startsWith(targetDir + path.sep)) {
        return res.status(400).json({ error: 'Invalid file path' });
      }

      fs.writeFileSync(resolvedFilePath, buffer);
      const url = `/uploads/prompt_examples/${scopeFolder}/${fileName}`;
      const thumbnailUrl = spec.kind === 'image'
        ? `/api/thumbnails/uploads/prompt_examples/${scopeFolder}/${fileName}`
        : undefined;

      res.json({
        success: true,
        media: {
          id: `m_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          kind: spec.kind,
          url,
          thumbnailUrl,
          role: 'example',
        },
      });
    } catch (e: any) {
      console.error('[Prompt Media Upload] Failed:', e);
      res.status(500).json({ error: e?.message || '上传示例文件失败' });
    }
  });

  // Legacy bulk personal template save endpoint (kept compatible, preserves media_json)
  app.post('/api/templates', requireAuth, (req: any, res) => {
    try {
      const userId = Number(req.session.user?.id);
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      if (!Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Templates payload must be an array' });
      }
      const templateType = resolveTemplateType(req.query.type);
      const seenIds = new Set<string>();
      const sanitized: Array<{ id: string; name: string; prompt: string; media: SanitizedPromptMedia[] }> = [];
      for (let i = 0; i < Math.min(req.body.length, 500); i++) {
        const raw = req.body[i];
        if (raw?.isSystem || raw?.scope === 'system') continue;
        const name = typeof raw?.name === 'string' ? raw.name.trim().slice(0, 200) : '';
        const prompt = typeof raw?.prompt === 'string' ? raw.prompt.trim().slice(0, 20000) : '';
        if (!name || !prompt) continue;
        let id = typeof raw?.id === 'string' && raw.id.trim()
          ? raw.id.trim().slice(0, 100)
          : `${Date.now()}_${i}`;
        if (seenIds.has(id)) {
          id = `${id}_${i}`;
        }
        seenIds.add(id);
        sanitized.push({ id, name, prompt, media: sanitizePromptMedia(raw?.media) });
      }

      const replaceUserTemplates = db.transaction((items: Array<{ id: string; name: string; prompt: string; media: SanitizedPromptMedia[] }>) => {
        db.prepare('DELETE FROM prompt_templates WHERE user_id = ? AND type = ?').run(userId, templateType);
        const insertStmt = db.prepare(
          'INSERT INTO prompt_templates (id, user_id, type, name, prompt, media_json, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)'
        );
        items.forEach((item, index) => {
          insertStmt.run(item.id, userId, templateType, item.name, item.prompt, JSON.stringify(item.media), index);
        });
      });
      replaceUserTemplates(sanitized);
      res.json({
        success: true,
        templates: sanitized.map((item) => ({
          ...item,
          type: templateType,
          scope: 'personal',
          isSystem: false,
        })),
      });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Failed to save templates' });
    }
  });

  // API route for gallery images (with DB permission check)
  app.get('/api/gallery/:img', requireAuth, (req: any, res) => {
    const imgName = req.params.img;
    const user = req.session.user;
    
    // Check DB for asset permissions
    const asset = db.prepare('SELECT * FROM assets WHERE file_path LIKE ?').get(`%${imgName}`) as any;
    
    if (asset) {
      if (user.role !== 'admin' && asset.user_id !== user.id) {
        return res.status(403).json({ error: "Access denied" });
      }
      
      const fullPath = path.join(__dirname, asset.file_path.startsWith('uploads/') ? '' : 'download', asset.file_path);
      if (fs.existsSync(fullPath)) {
        return res.sendFile(fullPath);
      }
    }

    // Fallback for user-specific directories if not in DB yet
    const userPath = path.join(downloadDir, user.role === 'admin' ? '' : user.id.toString(), imgName);
    if (fs.existsSync(userPath)) {
       return res.sendFile(userPath);
    }
    
    res.status(404).json({ error: "Image not found" });
  });

  // CDP (Chrome DevTools Protocol) Chrome Browser Status and Auto-Launcher APIs
  app.get('/api/chrome/status', requireAuth, async (req: any, res) => {
    try {
      // 1. Check if server local port 9222 is active
      let localCdpActive = false;
      try {
        const response = await fetch('http://localhost:9222/json/version', { signal: AbortSignal.timeout(1000) });
        if (response.ok) {
          localCdpActive = true;
        }
      } catch (e) {}

      // 2. Fetch if any workers are currently online
      const activeWorkers = db.prepare("SELECT name, token, status FROM workers WHERE last_seen > datetime('now', '-30 seconds')").all() as any[];
      const onlineWorkersCount = activeWorkers.filter(w => w.status !== 'offline').length;

      res.json({
        localCdpActive,
        onlineWorkersCount,
        activeWorkers: activeWorkers.map(w => ({ name: w.name, status: w.status }))
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/chrome/launch', requireAuth, async (req: any, res) => {
    try {
      console.log('🔮 触发 CDP 静默配置与 Chrome 启动指令...');
      
      // 1. 尝试在服务器本地调起 Chrome (适用于本地化单机运行场景)
      let localLaunchResult = false;
      const isLocal = req.hostname === 'localhost' || req.hostname === '127.0.0.1';
      if (isLocal) {
        console.log('   🖥️ 检测到本地单机访问模式，正在本地尝试调起 Chrome...');
        localLaunchResult = await ensureBrowserLaunched();
      } else {
        // 如果是云端运行，我们也静默尝试 (不阻碍后面向 worker 队列广播指令)
        ensureBrowserLaunched().catch(() => {});
      }

      // 2. 向所有活跃的节点 (Worker) 广播 Chrome CDP 调起指令
      const workers = db.prepare("SELECT token FROM workers WHERE last_seen > datetime('now', '-1 minute')").all() as any[];
      let workerCount = 0;
      for (const w of workers) {
        dispatcherService.sendCommandToWorker(w.token, 'launch_chrome');
        workerCount++;
      }

      res.json({
        success: true,
        localLaunch: localLaunchResult,
        broadcastedWorkersCount: workerCount,
        message: `Chrome CDP 启动指令已成功处理并广播到 ${workerCount} 个活动节点！`
      });
    } catch (e: any) {
      console.error('❌ CDP 智能唤醒 Chrome 异常:', e);
      res.status(500).json({ error: e.message });
    }
  });

  const oldConfigPath = path.join(__dirname, 'config.json');
  
  // 迁移逻辑
  if (!fs.existsSync(configPath) && fs.existsSync(oldConfigPath)) {
    try {
      fs.copyFileSync(oldConfigPath, configPath);
    } catch (e) {}
  }

  const defaultConfig = { 
    systemDownloadsDir: path.join(os.homedir(), 'Downloads'),
    xhsHomepageUrl: '',
    pasteMin: 5,
    pasteMax: 5,
    clickMin: 8,
    clickMax: 8,
    downloadMin: 120,
    downloadMax: 120,
    taskMin: 5,
    taskMax: 5,
    downloadCheckDelay: 1,
    downloadRetries: 3,
    imageQuality: 'performance',
    watermarkRoiWPercent: 15,
    watermarkRoiHPercent: 10,
    videoConcurrency: 1,
    dispatchStrategy: 'all',
    globalConcurrency: 3,
    headless: true,
    aiVideoMaxAutoRetries: 2,
    aiVideoAutoRestartBrowser: true,
    aiVideoIdleRestartThreshold: 40,
    xhsPrompt: `【核心要求：请务必深度结合我上传的“小红书封面图片”以及下方的视频分镜描述来创作。你生成的一切内容（包含标题、正文、情感基调与话题）都应该与这张封面图的视觉主题、画面主体、配色、情绪和文字标签高度契合，体现出根据封面图量身定制的原生质感。】

你是一个小红书爆款文案专家。请结合我上传的封面图片，并根据以下提供的视频分镜画面描述，为我制作一个小红书发布的标题、正文和话题标签：

视频分镜详情：
{storyboardTexts}

请遵循以下极严限制：
1. **标题**（xhsTitle）：标题必须短小精悍且极具吸引力（例如使用爆款问句、感叹句、情绪词、emoji），且**总字数（包含文字、标点、特殊符号和emoji）绝对不能超过20字**（严格 ≤ 20字）。
2. **正文**（xhsBody）：正文要求生动活泼，语气要像小红书个人博主日常分享，分段清晰，善用表情符号/emoji。**绝对不能出现任何营销、导流、推广、购买、加好友、链接、加微信等政治敏感/营销广告引导语**，以天然真实原生态分享为主。
3. **话题**（xhsTags）：精选**刚好 10 个**极具热度和深度相关的爆款小红书话题。格式为“#话题1 #话题2 ...”，每个话题带#号，空格隔开，严格返回正好 10 个，不能多也不能少。

请使用以下标准的纯JSON格式返回：
{
  "xhsTitle": "20字内极富吸引力小红书标题",
  "xhsBody": "元气活泼的小红书正文...",
  "xhsTags": "#话题1 #话题2 #话题3 #话题4 #话题5 #话题6 #话题7 #话题8 #话题9 #话题10"
}`
  };

  app.get('/api/config', (req, res) => {
    if (fs.existsSync(configPath)) {
      try {
        const savedConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        res.json({ ...defaultConfig, ...savedConfig });
      } catch (e) {
        res.json(defaultConfig);
      }
    } else {
      res.json(defaultConfig);
    }
  });

  app.post('/api/config', requireAdmin, (req, res) => {
    try {
        const body = req.body;
        console.log(`[Config] Admin is updating config...`, body);

        if (!body.xhsPrompt || !body.xhsPrompt.trim()) {
            return res.status(400).json({ error: '小红书笔记提示词不能为空！' });
        }

        // Strict server-side clamping for AI video self-healing config fields
        // Automatically enforce Rec.709 color protection and single-channel video queue
        const sanitizedSelfHeal = normalizeSelfHealConfig(body);
        const sanitizedBody = {
            ...body,
            ...sanitizedSelfHeal,
            videoColorProtection: 'bt709',
            videoConcurrency: 1
        };
        
        // 1. Save to File
        if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify(sanitizedBody, null, 2));
        
        // 2. Save to Database
        const configJson = JSON.stringify(sanitizedBody);
        try {
            const hasEntry = db.prepare('SELECT 1 FROM system_config WHERE key = ?').get('app_config');
            if (hasEntry) {
                // 如果数据库还没有 updated_at 列，这条语句可能会在第一次运行时失败
                // 没关系，上面的补全逻辑会自动处理，或者我们这里直接更新 value
                db.prepare('UPDATE system_config SET value = ? WHERE key = ?').run(configJson, 'app_config');
                // 尝试更新一下时间戳，即使没有这一列也不影响主流程
                try { db.exec("UPDATE system_config SET updated_at = CURRENT_TIMESTAMP WHERE key = 'app_config'"); } catch(e){}
            } else {
                db.prepare('INSERT INTO system_config (key, value) VALUES (?, ?)').run('app_config', configJson);
            }
            console.log(`[Config] DB sync successful.`);
        } catch (dbErr) {
            console.error(`[Config] DB sync failed:`, dbErr);
            // Non-fatal for the file save, but let's log it
        }
        
        // 3. Poke Dispatcher & sync self-healing settings to online workers
        if (dispatcherService && typeof dispatcherService.poke === 'function') {
            dispatcherService.broadcastSelfHealConfig();
            dispatcherService.poke();
            console.log(`[Config] Dispatcher poked.`);
        }
        
        res.json({ success: true });
    } catch (e: any) {
        console.error(`[Config] Route Error:`, e);
        res.status(500).json({ error: e.message || 'Internal Server Error' });
    }
  });

  app.get('/api/admin/env-status', requireAdmin, async (req, res) => {
    try {
      let savedConfig: any = {};
      if (fs.existsSync(configPath)) {
        try {
          savedConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        } catch {}
      }

      const platform = os.platform();
      const homeDir = os.homedir();

      // 1. Detect Chrome executable
      const customChrome = typeof savedConfig.chromePath === 'string' ? savedConfig.chromePath.trim() : '';
      let chromeFound = false;
      let chromeResolvedPath = '';
      let chromeSource: 'custom' | 'auto' | 'missing' = 'missing';

      if (customChrome && fs.existsSync(customChrome)) {
        chromeFound = true;
        chromeResolvedPath = customChrome;
        chromeSource = 'custom';
      } else {
        const candidates: string[] = [];
        if (platform === 'win32') {
          candidates.push(
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
          );
          if (process.env.LOCALAPPDATA) {
            candidates.push(path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe'));
          }
          if (homeDir) {
            candidates.push(path.join(homeDir, 'AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'));
          }
        } else if (platform === 'darwin') {
          candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
        } else {
          candidates.push(
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/google-chrome-unstable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser'
          );
        }
        const autoChrome = candidates.find((p) => fs.existsSync(p));
        if (autoChrome) {
          chromeFound = true;
          chromeResolvedPath = autoChrome;
          chromeSource = 'auto';
        } else {
          chromeResolvedPath = customChrome || candidates[0] || '';
          chromeSource = 'missing';
        }
      }

      // 2. Detect Gemini Browser UserDataDir
      const customUserData = typeof savedConfig.userDataDir === 'string' ? savedConfig.userDataDir.trim() : '';
      const defaultUserData = platform === 'win32' ? 'C:\\ChromeDebug' : path.join(dataDir, 'gemini-chrome');
      const resolvedUserData = customUserData || defaultUserData;

      // 3. Detect System Downloads Dir
      const customDownloads = typeof savedConfig.systemDownloadsDir === 'string' ? savedConfig.systemDownloadsDir.trim() : '';
      const defaultDownloads = path.join(homeDir, 'Downloads');
      const resolvedDownloads = customDownloads || defaultDownloads;
      const downloadsExists = fs.existsSync(resolvedDownloads);

      // 4. Detect Real-ESRGAN binary
      const isWin = platform === 'win32';
      const binName = isWin ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';
      const customEsrgan = typeof savedConfig.realesrganPath === 'string' ? savedConfig.realesrganPath.trim() : '';
      let esrganFound = false;
      let esrganResolvedPath = '';
      let esrganSource: 'custom' | 'auto' | 'missing' = 'missing';

      const checkCustomExists = (raw: string): string => {
        if (!raw) return '';
        if (fs.existsSync(raw)) return raw;
        const abs = path.resolve(process.cwd(), raw);
        if (fs.existsSync(abs)) return abs;
        return '';
      };

      const customResolved = checkCustomExists(customEsrgan);
      if (customResolved) {
        esrganFound = true;
        esrganResolvedPath = customResolved;
        esrganSource = 'custom';
      } else {
        const autoCandidates = [
          path.join(process.cwd(), binName),
          path.join(process.cwd(), 'bin', binName),
          path.join(process.cwd(), 'tools', binName),
          path.join(process.cwd(), 'realesrgan', binName),
          path.join(process.cwd(), 'realesrgan-ncnn-vulkan', binName),
        ];
        const autoHit = autoCandidates.find((p) => fs.existsSync(p));
        if (autoHit) {
          esrganFound = true;
          esrganResolvedPath = autoHit;
          esrganSource = 'auto';
        } else {
          // Check PATH non-blockingly via where / which
          const locator = isWin ? 'where' : 'which';
          const pathHit = await new Promise<string>((resolve) => {
            execFile(locator, [binName], { timeout: 2000 }, (err, stdout) => {
              if (err || !stdout) return resolve('');
              const firstLine = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
              resolve(firstLine);
            });
          });
          if (pathHit) {
            esrganFound = true;
            esrganResolvedPath = pathHit;
            esrganSource = 'auto';
          } else {
            esrganFound = false;
            esrganResolvedPath = customEsrgan || '';
            esrganSource = 'missing';
          }
        }
      }

      res.json({
        platform,
        chrome: {
          found: chromeFound,
          path: chromeResolvedPath,
          source: chromeSource,
        },
        userDataDir: {
          path: resolvedUserData,
          exists: fs.existsSync(resolvedUserData),
          source: customUserData ? 'custom' : 'auto',
          defaultPath: defaultUserData,
        },
        systemDownloadsDir: {
          path: resolvedDownloads,
          exists: downloadsExists,
          source: customDownloads ? 'custom' : 'auto',
          defaultPath: defaultDownloads,
        },
        realesrgan: {
          found: esrganFound,
          path: esrganResolvedPath,
          source: esrganSource,
        },
      });
    } catch (e: any) {
      console.error('[EnvStatus] Detection error:', e);
      res.status(500).json({ error: e.message || 'Failed to detect environment' });
    }
  });

  app.post('/api/admin/realesrgan/setup', requireAdmin, async (req, res) => {
    try {
      console.log('[Real-ESRGAN Setup] Initiated via API...');
      const execPath = await downloadAndSetupRealESRGAN((msg) => {
        console.log(`[Real-ESRGAN Setup Progress] ${msg}`);
      });

      // Automatically update the config to use this path
      let config: any = {};
      try {
        const configRow = db.prepare('SELECT value FROM system_config WHERE key = ?').get('app_config') as any;
        if (configRow && configRow.value) {
          config = JSON.parse(configRow.value);
        }
      } catch (e) {}

      config.realesrganPath = execPath;

      // Save to File
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

      // Save to Database
      const configJson = JSON.stringify(config);
      try {
        const hasEntry = db.prepare('SELECT 1 FROM system_config WHERE key = ?').get('app_config');
        if (hasEntry) {
          db.prepare('UPDATE system_config SET value = ? WHERE key = ?').run(configJson, 'app_config');
          try { db.exec("UPDATE system_config SET updated_at = CURRENT_TIMESTAMP WHERE key = 'app_config'"); } catch(e){}
        } else {
          db.prepare('INSERT INTO system_config (key, value) VALUES (?, ?)').run('app_config', configJson);
        }
      } catch (dbErr) {
        console.error(`[Real-ESRGAN Setup] DB sync failed:`, dbErr);
      }

      res.json({ success: true, path: execPath, message: '部署成功！执行路径已自动配置。' });
    } catch (e: any) {
      console.error('[Real-ESRGAN Setup] Error:', e);
      res.status(500).json({ error: e.message || '部署失败，请检查网络连接。' });
    }
  });

  // Open Background Music Folder (BGM) in OS File Explorer (Admin only)
  app.post('/api/config/open-bgm', requireAuth, requireAdmin, (req, res) => {
    try {
      if (!fs.existsSync(bgmDir)) {
        fs.mkdirSync(bgmDir, { recursive: true });
      }

      const platform = process.platform;
      let command = '';
      if (platform === 'win32') {
        command = `explorer.exe "${bgmDir.replace(/\//g, '\\')}"`;
      } else if (platform === 'darwin') {
        command = `open "${bgmDir}"`;
      } else {
        command = `xdg-open "${bgmDir}"`;
      }

      console.log(`[BGM] Executing command: ${command}`);
      exec(command, (err) => {
        if (err) {
          console.error('[BGM] Failed to open folder using OS command:', err);
          return res.status(500).json({ error: `无法调用系统命令打开目录: ${err.message}. 该目录路径为: ${bgmDir}` });
        }
        res.json({ success: true, message: '成功调用系统打开指定目录', path: bgmDir });
      });
    } catch (e: any) {
      console.error('[BGM] Error opening folder:', e);
      res.status(500).json({ error: e.message });
    }
  });

  const resolutionCache = new Map<string, string>();

  // Get all downloaded images
  app.get('/api/images', requireAuth, checkAccess, async (req: any, res) => {
    const user = req.session.user;
    
    let query = 'SELECT assets.*, users.username FROM assets LEFT JOIN users ON assets.user_id = users.id WHERE type = ?';
    let params: any[] = ['image'];

    if (user.role !== 'admin') {
      query += ' AND assets.user_id = ?';
      params.push(user.id);
    }

    query += ' ORDER BY assets.id DESC';

    try {
      const rows = db.prepare(query).all(...params) as any[];
      const results = await Promise.all(rows.map(async (row) => {
        const filePath = row.file_path.replace(/\\/g, '/');
        const absPath = path.join(downloadDir, row.file_path);
        
        let resolutionTag = resolutionCache.get(absPath);
        if (resolutionTag) {
          return {
            id: row.id,
            path: filePath,
            userId: row.user_id,
            username: row.username,
            createdAt: row.created_at,
            groupId: row.group_id,
            resolutionTag
          };
        }

        resolutionTag = '1K';
        if (fs.existsSync(absPath)) {
          try {
            const meta = await sharp(absPath).metadata();
            if (meta.width && meta.height) {
              const maxDim = Math.max(meta.width, meta.height);
              const minDim = Math.min(meta.width, meta.height);
              if (maxDim >= 3200 || minDim >= 2160) {
                resolutionTag = '4K';
              } else if (maxDim >= 2000 || minDim >= 1400) {
                resolutionTag = '2K';
              }
            }
          } catch (e) {
            // ignore
          }
        }
        
        resolutionCache.set(absPath, resolutionTag);
        
        return {
          id: row.id,
          path: filePath,
          userId: row.user_id,
          username: row.username,
          createdAt: row.created_at,
          groupId: row.group_id,
          resolutionTag
        };
      }));
      res.json(results);
    } catch (err) {
      console.error('Failed to read images from DB:', err);
      res.status(500).json({ error: 'Failed to read images' });
    }
  });

  // Get all custom asset groups (folders)
  app.get('/api/groups', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const type = req.query.type as string; // 'image' or 'video'
    let query = 'SELECT * FROM asset_groups WHERE 1=1';
    let params: any[] = [];
    if (user.role !== 'admin') {
      query += ' AND user_id = ?';
      params.push(user.id);
    }
    if (type) {
      query += ' AND type = ?';
      params.push(type);
    }
    query += ' ORDER BY created_at DESC';
    try {
      const rows = db.prepare(query).all(...params) as any[];
      res.json(rows);
    } catch (err) {
      console.error('Failed to read groups from DB:', err);
      res.status(500).json({ error: 'Failed to read groups' });
    }
  });

  // Create a new custom group
  app.post('/api/groups', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const { name, type } = req.body;
    const groupType = type || 'image'; // default to 'image' for backwards compatibility
    if (!name || !name.trim()) {
      return res.status(400).json({ error: '组名不能为空' });
    }
    try {
      const stmt = db.prepare('INSERT INTO asset_groups (user_id, name, type) VALUES (?, ?, ?)');
      const result = stmt.run(user.id, name.trim(), groupType);
      res.json({ success: true, id: result.lastInsertRowid, user_id: user.id, name: name.trim(), type: groupType });
    } catch (err) {
      console.error('Failed to create group:', err);
      res.status(500).json({ error: 'Failed to create group' });
    }
  });

  // Rename an existing custom group
  app.put('/api/groups/:id', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const groupId = parseInt(req.params.id, 10);
    const { name } = req.body;
    
    if (isNaN(groupId)) {
      return res.status(400).json({ error: '无效的分组ID' });
    }
    if (!name || !name.trim()) {
      return res.status(400).json({ error: '组名不能为空' });
    }

    try {
      // Verify existence and ownership if user is not admin
      const groupQuery = user.role === 'admin'
        ? 'SELECT * FROM asset_groups WHERE id = ?'
        : 'SELECT * FROM asset_groups WHERE id = ? AND user_id = ?';
      const groupParams = user.role === 'admin' ? [groupId] : [groupId, user.id];
      const group = db.prepare(groupQuery).get(...groupParams) as any;
      if (!group) {
        return res.status(404).json({ error: '分组未找到或无权操作' });
      }

      db.prepare('UPDATE asset_groups SET name = ? WHERE id = ?').run(name.trim(), groupId);
      res.json({ success: true, id: groupId, name: name.trim() });
    } catch (err: any) {
      console.error('Failed to rename group:', err);
      res.status(500).json({ error: '修改组名失败' });
    }
  });

  // Move an asset to a custom group (or set to null, i.e. move out of any group)
  app.post('/api/groups/move', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const { filePath, groupId, type } = req.body;
    if (!filePath) {
      return res.status(400).json({ error: '缺少资源路径' });
    }
    const assetType = type || 'image'; // default to 'image' for backward compatibility
    // Normalize path to match DB representation
    const dbPath1 = filePath.replace(/\//g, '\\');
    const dbPath2 = filePath.replace(/\\/g, '/');
    const parsedGroupId = groupId === null ? null : parseInt(groupId, 10);
    try {
      // Check if group belongs to user if not admin
      if (parsedGroupId !== null && !isNaN(parsedGroupId) && user.role !== 'admin') {
        const group = db.prepare('SELECT * FROM asset_groups WHERE id = ? AND user_id = ?').get(parsedGroupId, user.id);
        if (!group) {
          return res.status(403).json({ error: '无权操作此分组' });
        }
      }
      
      const stmt = db.prepare('UPDATE assets SET group_id = ? WHERE (file_path = ? OR file_path = ?) AND type = ?');
      const result = stmt.run(parsedGroupId, dbPath1, dbPath2, assetType);
      
      res.json({ success: true, changes: result.changes });
    } catch (err) {
      console.error('Failed to move asset to group:', err);
      res.status(500).json({ error: 'Failed to move asset to group' });
    }
  });

  // Delete a group only if it's empty
  app.delete('/api/groups/:id', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const groupId = parseInt(req.params.id, 10);
    if (isNaN(groupId)) {
      return res.status(400).json({ error: '无效的分组ID' });
    }
    try {
      // 1. Verify existence and ownership if user is not admin
      const groupQuery = user.role === 'admin'
        ? 'SELECT * FROM asset_groups WHERE id = ?'
        : 'SELECT * FROM asset_groups WHERE id = ? AND user_id = ?';
      const groupParams = user.role === 'admin' ? [groupId] : [groupId, user.id];
      const group = db.prepare(groupQuery).get(...groupParams) as any;
      if (!group) {
        return res.status(404).json({ error: '分组未找到或无权操作' });
      }

      // 2. Check if group contains any assets (images or videos)
      const assetsInGroup = db.prepare('SELECT COUNT(*) as count FROM assets WHERE group_id = ?').get(groupId) as any;
      if (assetsInGroup && assetsInGroup.count > 0) {
        return res.status(400).json({ error: '该组内存有资源，不支持删除。请先将资源移动至其他分组。' });
      }

      // 3. Delete group
      db.prepare('DELETE FROM asset_groups WHERE id = ?').run(groupId);
      res.json({ success: true });
    } catch (err) {
      console.error('Failed to delete group:', err);
      res.status(500).json({ error: 'Failed to delete group' });
    }
  });

  // Batch download images as a zip
  app.post('/api/images/batch-download', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const { filePaths } = req.body;
    
    if (!filePaths || !Array.isArray(filePaths) || filePaths.length === 0) {
      return res.status(400).json({ error: '请先选择需要下载的图片' });
    }

    try {
      const zip = new AdmZip(undefined, { method: 0 });
      const addedNames = new Set<string>();

      for (const filePath of filePaths) {
        if (!filePath) continue;

        // Security check: verify this user owns the asset or is an admin
        let assetQuery = 'SELECT * FROM assets WHERE (file_path = ? OR file_path = ?) AND type = ?';
        let assetParams = [filePath, filePath.replace(/\//g, '\\'), 'image'];
        
        if (user.role !== 'admin') {
          assetQuery += ' AND user_id = ?';
          assetParams.push(user.id);
        }

        const asset = db.prepare(assetQuery).get(...assetParams) as any;
        if (!asset) {
          // Skip unauthorized assets silently
          continue;
        }

        // Locate absolute path on disk
        let relativePath = filePath;
        if (relativePath.startsWith('/')) {
          relativePath = relativePath.substring(1);
        }

        let fullPath = '';
        if (relativePath.startsWith('uploads/')) {
          fullPath = path.join(__dirname, relativePath);
        } else if (relativePath.startsWith('downloads/')) {
          fullPath = path.join(__dirname, 'download', relativePath.substring('downloads/'.length));
        } else if (relativePath.startsWith('download/')) {
          fullPath = path.join(__dirname, relativePath);
        } else {
          const tryUploadPath = path.join(__dirname, 'uploads', relativePath);
          if (fs.existsSync(tryUploadPath)) {
            fullPath = tryUploadPath;
          } else {
            const tryDownloadPath = path.join(__dirname, 'download', relativePath);
            if (fs.existsSync(tryDownloadPath)) {
              fullPath = tryDownloadPath;
            } else {
              fullPath = path.join(__dirname, relativePath);
            }
          }
        }

        if (fs.existsSync(fullPath)) {
          let fileName = path.basename(fullPath);
          let baseName = fileName;
          let ext = '';
          const lastDot = fileName.lastIndexOf('.');
          if (lastDot !== -1) {
            baseName = fileName.substring(0, lastDot);
            ext = fileName.substring(lastDot);
          }

          let counter = 1;
          while (addedNames.has(fileName)) {
            fileName = `${baseName}_${counter}${ext}`;
            counter++;
          }
          addedNames.add(fileName);

          zip.addLocalFile(fullPath, '', fileName);
        }
      }

      if (addedNames.size === 0) {
        return res.status(404).json({ error: '选中的图片在服务器上未找到，无法打包' });
      }

      // Disable compression for all entries to prevent memory limit crashes and event loop blockages with large media files
      try {
        zip.getEntries().forEach((entry: any) => {
          if (entry && entry.header) {
            entry.header.method = 0; // 0 is STORE (no compression)
          }
        });
      } catch (err) {
        console.warn('Failed to set method on zip entries:', err);
      }

      const zipBuffer = zip.toBuffer();
      
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename=images_batch_download_${Date.now()}.zip`);
      res.setHeader('Content-Length', zipBuffer.length);
      res.send(zipBuffer);

    } catch (err: any) {
      console.error('Batch download failed:', err);
      res.status(500).json({ error: `批量打包下载失败: ${err.message || err}` });
    }
  });

  // Batch move assets to a group
  app.post('/api/groups/batch-move', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const { filePaths, groupId, type } = req.body;
    
    if (!filePaths || !Array.isArray(filePaths) || filePaths.length === 0) {
      return res.status(400).json({ error: '未选择任何资源' });
    }

    const assetType = type || 'image'; // default to 'image'
    const parsedGroupId = groupId === null ? null : parseInt(groupId, 10);
    try {
      if (parsedGroupId !== null && !isNaN(parsedGroupId) && user.role !== 'admin') {
        const group = db.prepare('SELECT * FROM asset_groups WHERE id = ? AND user_id = ?').get(parsedGroupId, user.id);
        if (!group) {
          return res.status(403).json({ error: '无权操作此分组' });
        }
      }

      const stmt = db.prepare('UPDATE assets SET group_id = ? WHERE (file_path = ? OR file_path = ?) AND type = ?' + (user.role === 'admin' ? '' : ' AND user_id = ?'));
      
      let updatedCount = 0;
      db.transaction(() => {
        for (const fp of filePaths) {
          const dbPath1 = fp.replace(/\//g, '\\');
          const dbPath2 = fp.replace(/\\/g, '/');
          const params = user.role === 'admin' 
            ? [parsedGroupId, dbPath1, dbPath2, assetType] 
            : [parsedGroupId, dbPath1, dbPath2, assetType, user.id];
          const resInfo = stmt.run(...params);
          updatedCount += resInfo.changes;
        }
      })();

      res.json({ success: true, updatedCount });
    } catch (err) {
      console.error('Failed to batch move assets:', err);
      res.status(500).json({ error: '批量移动资源失败' });
    }
  });

  let ffprobeAvailable: boolean | null = null;

  const formatVideoResolutionTag = (width: number, height: number): string => {
    const maxDim = Math.max(width, height);
    const minDim = Math.min(width, height);
    if (minDim >= 2000 || maxDim >= 3600) return '4K';
    if (minDim >= 1350 || maxDim >= 2400) return '2K';
    if (minDim >= 1000 || maxDim >= 1800) return '1080P';
    if (minDim >= 680 || maxDim >= 1200) return '720P';
    if (minDim >= 440) return '480P';
    if (minDim >= 320) return '360P';
    return minDim > 0 ? `${minDim}P` : '';
  };

  /**
   * 纯 Node.js 快速解析 MP4/MOV moov->trak->tkhd 盒子读取真实分辨率（零外部进程，跳过 mdat，单文件 <1ms）
   */
  const readMp4DimensionsFast = (absPath: string): { width: number; height: number } | null => {
    let fd: number | null = null;
    try {
      const stat = fs.statSync(absPath);
      const fileSize = stat.size;
      if (fileSize < 32) return null;

      fd = fs.openSync(absPath, 'r');
      const headerBuf = Buffer.alloc(16);
      let offset = 0;

      for (let boxCount = 0; boxCount < 64 && offset + 8 <= fileSize; boxCount++) {
        const readLen = Math.min(16, fileSize - offset);
        const bytes = fs.readSync(fd, headerBuf, 0, readLen, offset);
        if (bytes < 8) break;

        let boxSize = headerBuf.readUInt32BE(0);
        const boxType = headerBuf.toString('ascii', 4, 8);
        let headerSize = 8;

        if (boxSize === 1) {
          if (bytes < 16) break;
          boxSize = Number(headerBuf.readBigUInt64BE(8));
          headerSize = 16;
        } else if (boxSize === 0) {
          boxSize = fileSize - offset;
        }

        if (!Number.isFinite(boxSize) || boxSize < headerSize || offset + boxSize > fileSize) {
          break;
        }

        if (boxType === 'moov') {
          const payloadLen = boxSize - headerSize;
          if (payloadLen <= 0 || payloadLen > 16 * 1024 * 1024) return null;
          const moovBuf = Buffer.alloc(payloadLen);
          const got = fs.readSync(fd, moovBuf, 0, payloadLen, offset + headerSize);
          if (got < 16) return null;

          // 在 moov 内遍历 trak -> tkhd
          let pos = 0;
          while (pos + 8 <= got) {
            let childSize = moovBuf.readUInt32BE(pos);
            const childType = moovBuf.toString('ascii', pos + 4, pos + 8);
            let childHeader = 8;
            if (childSize === 1 && pos + 16 <= got) {
              childSize = Number(moovBuf.readBigUInt64BE(pos + 8));
              childHeader = 16;
            } else if (childSize === 0) {
              childSize = got - pos;
            }
            if (childSize < childHeader || pos + childSize > got) break;

            if (childType === 'trak') {
              let tPos = pos + childHeader;
              const tEnd = pos + childSize;
              while (tPos + 8 <= tEnd) {
                let subSize = moovBuf.readUInt32BE(tPos);
                const subType = moovBuf.toString('ascii', tPos + 4, tPos + 8);
                let subHeader = 8;
                if (subSize === 1 && tPos + 16 <= tEnd) {
                  subSize = Number(moovBuf.readBigUInt64BE(tPos + 8));
                  subHeader = 16;
                } else if (subSize === 0) {
                  subSize = tEnd - tPos;
                }
                if (subSize < subHeader || tPos + subSize > tEnd) break;

                if (subType === 'tkhd') {
                  const dataStart = tPos + subHeader;
                  if (dataStart + 84 <= tPos + subSize) {
                    const version = moovBuf[dataStart];
                    const wOff = dataStart + (version === 1 ? 88 : 76);
                    const hOff = dataStart + (version === 1 ? 92 : 80);
                    if (hOff + 4 <= tPos + subSize) {
                      const width = Math.round(moovBuf.readUInt32BE(wOff) / 65536);
                      const height = Math.round(moovBuf.readUInt32BE(hOff) / 65536);
                      if (width >= 64 && height >= 64 && width <= 16384 && height <= 16384) {
                        return { width, height };
                      }
                    }
                  }
                }
                tPos += subSize;
              }
            }
            pos += childSize;
          }
          return null;
        }

        offset += boxSize;
      }
      return null;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  };

  const execFileOutput = (bin: string, args: string[], timeoutMs = 8000): Promise<{ stdout: string; stderr: string; code: number | null; enoent: boolean }> =>
    new Promise((resolve) => {
      execFile(bin, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err: any, stdout, stderr) => {
        resolve({
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          enoent: err?.code === 'ENOENT'
        });
      });
    });

  const parseFfmpegVideoDimensions = (output: string): { width: number; height: number } | null => {
    const lines = output.split(/\r?\n/);
    for (const line of lines) {
      if (!/Stream\s+#\d+:\d+.*Video:/i.test(line)) continue;
      const match = line.match(/,\s*(\d{2,5})x(\d{2,5})(?:\s*\[|,|\s|$)/);
      if (match) {
        const width = parseInt(match[1], 10);
        const height = parseInt(match[2], 10);
        if (width > 0 && height > 0) return { width, height };
      }
    }
    return null;
  };

  const probeVideoDimensionsFallback = async (absPath: string): Promise<{ width: number; height: number } | null> => {
    if (ffprobeAvailable !== false) {
      const probe = await execFileOutput('ffprobe', [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height',
        '-of', 'csv=s=x:p=0',
        absPath
      ]);
      if (probe.enoent) {
        ffprobeAvailable = false;
      } else {
        ffprobeAvailable = true;
        const m = probe.stdout.trim().match(/^(\d{2,5})x(\d{2,5})/);
        if (m) {
          const width = parseInt(m[1], 10);
          const height = parseInt(m[2], 10);
          if (width > 0 && height > 0) return { width, height };
        }
      }
    }

    const bins = Array.from(new Set(['ffmpeg', ffmpegInstaller?.path].filter(Boolean) as string[]));
    for (const bin of bins) {
      const res = await execFileOutput(bin, ['-hide_banner', '-i', absPath]);
      if (res.enoent) continue;
      const dims = parseFfmpegVideoDimensions(res.stderr || res.stdout);
      if (dims) return dims;
    }
    return null;
  };

  const fallbackResolutionFromTaskData = (taskData: any, finalPath: string): string => {
    if (!taskData) return '';
    const subTasks = Array.isArray(taskData) ? taskData : (Array.isArray(taskData.tasks) ? taskData.tasks : []);
    if (subTasks.length > 0) {
      const matched = subTasks.find((t: any) =>
        Array.isArray(t?.downloadedFiles) && t.downloadedFiles.some((f: string) => f.replace(/\\/g, '/') === finalPath)
      ) || subTasks[0];
      const raw = matched?.downloadResolution || matched?.resolution;
      if (typeof raw === 'string' && raw.trim()) {
        return raw.trim().toUpperCase();
      }
    }
    return '';
  };

  // 非阻塞后台视频分辨率探测队列（结果持久化写入 SQLite assets 表，重启后 0 耗时）
  interface VideoProbeJob {
    assetId: number;
    absVideoPath: string;
    finalPath: string;
    taskData: any;
  }
  const videoProbeQueue: VideoProbeJob[] = [];
  const queuedVideoProbeIds = new Set<number>();
  let activeVideoProbes = 0;
  const MAX_BG_VIDEO_PROBES = 4;

  const updateAssetResolutionStmt = db.prepare(
    'UPDATE assets SET video_width = ?, video_height = ?, resolution_tag = ? WHERE id = ?'
  );

  const pumpVideoProbeQueue = () => {
    while (activeVideoProbes < MAX_BG_VIDEO_PROBES && videoProbeQueue.length > 0) {
      const job = videoProbeQueue.shift()!;
      activeVideoProbes++;
      setImmediate(async () => {
        try {
          let dims: { width: number; height: number } | null = null;
          if (fs.existsSync(job.absVideoPath)) {
            dims = readMp4DimensionsFast(job.absVideoPath);
            if (!dims) {
              dims = await probeVideoDimensionsFallback(job.absVideoPath);
            }
          }
          if (dims) {
            const tag = formatVideoResolutionTag(dims.width, dims.height);
            updateAssetResolutionStmt.run(dims.width, dims.height, tag, job.assetId);
          } else {
            const fallbackTag = fallbackResolutionFromTaskData(job.taskData, job.finalPath);
            if (fallbackTag) {
              updateAssetResolutionStmt.run(null, null, fallbackTag, job.assetId);
            }
          }
        } catch {
          // ignore individual probe failures
        } finally {
          queuedVideoProbeIds.delete(job.assetId);
          activeVideoProbes--;
          pumpVideoProbeQueue();
        }
      });
    }
  };

  const enqueueVideoResolutionProbe = (job: VideoProbeJob) => {
    if (queuedVideoProbeIds.has(job.assetId)) return;
    queuedVideoProbeIds.add(job.assetId);
    videoProbeQueue.push(job);
    pumpVideoProbeQueue();
  };

  // Get all downloaded videos（立即返回数据库记录不阻塞前端首屏，缺失分辨率的视频异步后台探测入库）
  app.get('/api/videos', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;

    let query = 'SELECT assets.*, users.username, tasks.data AS task_data FROM assets LEFT JOIN users ON assets.user_id = users.id LEFT JOIN tasks ON assets.job_id = tasks.id WHERE assets.type = ?';
    let params: any[] = ['video'];

    if (user.role !== 'admin') {
      query += ' AND assets.user_id = ?';
      params.push(user.id);
    }

    query += ' ORDER BY assets.id DESC';

    try {
      const rows = db.prepare(query).all(...params) as any[];
      const results = rows.map((row) => {
        let taskData = null;
        try { if (row.task_data) taskData = JSON.parse(row.task_data); } catch (e) {}

        let finalPath = row.file_path.replace(/\\/g, '/');
        if (finalPath.startsWith('downloads/videos/')) {
          finalPath = finalPath.replace('downloads/videos/', '');
        }

        const resolutionTag = typeof row.resolution_tag === 'string' ? row.resolution_tag : '';
        if (!resolutionTag) {
          enqueueVideoResolutionProbe({
            assetId: row.id,
            absVideoPath: path.join(videoDownloadDir, finalPath),
            finalPath,
            taskData
          });
        }

        return {
          path: finalPath,
          userId: row.user_id,
          username: row.username,
          createdAt: row.created_at,
          jobId: row.job_id,
          taskData,
          resolutionTag,
          videoWidth: row.video_width || undefined,
          videoHeight: row.video_height || undefined,
          isPublished: row.is_published || 0
        };
      });
      res.json(results);
    } catch (err) {
      console.error('Failed to read videos from DB:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // 轻量接口：前端后台静默拉取已探测完成的视频分辨率角标（纯 SQLite 查询，毫秒级返回）
  app.post('/api/videos/resolutions', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const rawPaths: unknown = req.body?.paths;
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      return res.json({ resolutions: {}, pendingCount: 0 });
    }

    const wanted = new Set(
      rawPaths
        .filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length < 300)
        .slice(0, 500)
        .map(p => p.replace(/\\/g, '/'))
    );
    if (wanted.size === 0) {
      return res.json({ resolutions: {}, pendingCount: 0 });
    }

    try {
      let query = 'SELECT id, file_path, resolution_tag, video_width, video_height FROM assets WHERE type = ?';
      const params: any[] = ['video'];
      if (user.role !== 'admin') {
        query += ' AND user_id = ?';
        params.push(user.id);
      }
      const rows = db.prepare(query).all(...params) as any[];
      const resolutions: Record<string, { resolutionTag: string; videoWidth?: number; videoHeight?: number }> = {};
      let pendingCount = 0;

      for (const row of rows) {
        let normalized = String(row.file_path || '').replace(/\\/g, '/');
        if (normalized.startsWith('downloads/videos/')) {
          normalized = normalized.replace('downloads/videos/', '');
        }
        if (!wanted.has(normalized)) continue;
        if (row.resolution_tag) {
          resolutions[normalized] = {
            resolutionTag: row.resolution_tag,
            videoWidth: row.video_width || undefined,
            videoHeight: row.video_height || undefined
          };
        } else if (queuedVideoProbeIds.has(row.id)) {
          pendingCount++;
        }
      }

      res.json({ resolutions, pendingCount });
    } catch (err) {
      console.error('Failed to fetch video resolutions:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Toggle is_published status for a video asset
  app.post('/api/videos/upload', requireAuth, checkAccess, express.json({ limit: '500mb' }), async (req: any, res) => {
    const user = req.session.user;
    const userId = user.id;
    const { videoUrl, videoBase64, filename, groupId } = req.body;

    if (!videoUrl && !videoBase64) {
      return res.status(400).json({ error: '必须提供 videoUrl 或 videoBase64' });
    }

    try {
      // Prepare user video download directory and thumbnail directory
      const userVideoDownloadDir = path.join(videoDownloadDir, userId.toString());
      const userVideoThumbDir = path.join(videoThumbDir, userId.toString());

      if (!fs.existsSync(userVideoDownloadDir)) fs.mkdirSync(userVideoDownloadDir, { recursive: true });
      if (!fs.existsSync(userVideoThumbDir)) fs.mkdirSync(userVideoThumbDir, { recursive: true });

      let targetFilename = filename || `video_${Date.now()}_${Math.floor(Math.random() * 1000)}.mp4`;
      // Ensure safe filename
      targetFilename = path.basename(targetFilename).replace(/[^a-zA-Z0-9_.-]/g, '_');
      if (!path.extname(targetFilename)) {
        targetFilename += '.mp4';
      }

      const finalPath = path.join(userVideoDownloadDir, targetFilename);

      if (videoUrl) {
        console.log(`[Video Upload] Downloading video from URL: ${videoUrl}`);
        const response = await fetch(videoUrl);
        if (!response.ok) {
          throw new Error(`无法从指定的 URL 下载视频, 状态码: ${response.status}`);
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        fs.writeFileSync(finalPath, buffer);
      } else if (videoBase64) {
        console.log(`[Video Upload] Saving video from base64`);
        const matches = videoBase64.match(/^data:video\/([a-zA-Z0-9+]+);base64,(.+)$/);
        let buffer;
        if (matches) {
          buffer = Buffer.from(matches[2], 'base64');
        } else {
          // Try direct base64
          buffer = Buffer.from(videoBase64, 'base64');
        }
        fs.writeFileSync(finalPath, buffer);
      }

      // Generate Thumbnail via FFmpeg
      const thumbFilename = targetFilename.replace(/\.[^/.]+$/, ".jpg");
      const thumbPath = path.join(userVideoThumbDir, thumbFilename);

      try {
        const { execa } = await import('execa');
        await execa('ffmpeg', [
          '-ss', '00:00:01.000',
          '-i', finalPath,
          '-vframes', '1',
          '-q:v', '2',
          '-y',
          thumbPath
        ]);
        console.log(`[Video Upload] Generated thumbnail at: ${thumbPath}`);
      } catch (thumbErr: any) {
        console.error('[Video Upload] Thumbnail generation error:', thumbErr.message);
      }

      // Log asset to db
      const relativePath = `${userId}/${targetFilename}`;
      const parsedGroupId = (groupId !== undefined && groupId !== null) ? parseInt(groupId, 10) : null;
      const targetGroupId = isNaN(parsedGroupId as number) ? null : parsedGroupId;

      db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path, group_id) VALUES (?, ?, ?, ?)')
        .run(userId, 'video', relativePath, targetGroupId);

      res.json({ success: true, filename: targetFilename, relativePath });
    } catch (err: any) {
      console.error('[Video Upload] Failed to save/process uploaded video:', err);
      res.status(500).json({ error: err.message || '上传并处理视频失败' });
    }
  });

  // Toggle is_published status for a video asset
  app.post('/api/videos/toggle-published', requireAuth, checkAccess, (req: any, res) => {
    const { videoPath, isPublished } = req.body;
    if (!videoPath) return res.status(400).json({ error: 'Video path required' });

    try {
      const dbPath1 = videoPath;
      const dbPath2 = videoPath.replace(/\//g, '\\');
      const dbPath3 = 'downloads/videos/' + videoPath;
      const dbPath4 = dbPath3.replace(/\//g, '\\');

      // Update in SQLite
      const result = db.prepare(`
        UPDATE assets 
        SET is_published = ? 
        WHERE file_path = ? OR file_path = ? OR file_path = ? OR file_path = ?
      `).run(isPublished ? 1 : 0, dbPath1, dbPath2, dbPath3, dbPath4);

      res.json({ success: true, isPublished: isPublished ? 1 : 0 });
    } catch (err: any) {
      console.error('Failed to toggle published status:', err);
      res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  // Crop a downloaded video using ffmpeg
  app.post('/api/videos/crop', requireAuth, checkAccess, async (req: any, res) => {
    const user = req.session.user;
    const { videoPath, x, y, width, height, groupId } = req.body;

    if (!videoPath) return res.status(400).json({ error: 'Video path required' });
    if (x === undefined || y === undefined || width === undefined || height === undefined) {
      return res.status(400).json({ error: 'Crop parameters (x, y, width, height) are required' });
    }

    // Input path
    const inputPath = path.join(videoDownloadDir, videoPath);
    if (!fs.existsSync(inputPath)) {
      return res.status(404).json({ error: '原视频文件不存在' });
    }

    try {
      const userVideoDownloadDir = path.join(videoDownloadDir, user.id.toString());
      const userVideoThumbDir = path.join(videoThumbDir, user.id.toString());

      if (!fs.existsSync(userVideoDownloadDir)) fs.mkdirSync(userVideoDownloadDir, { recursive: true });
      if (!fs.existsSync(userVideoThumbDir)) fs.mkdirSync(userVideoThumbDir, { recursive: true });

      // Generate a new safe filename
      const ext = path.extname(videoPath) || '.mp4';
      const targetFilename = `crop_${Date.now()}_${Math.floor(Math.random() * 1000)}${ext}`;
      const outputPath = path.join(userVideoDownloadDir, targetFilename);

      // Align crop parameters to even numbers for H.264
      let cropW = Math.round(width);
      let cropH = Math.round(height);
      let cropX = Math.round(x);
      let cropY = Math.round(y);

      if (cropW % 2 !== 0) cropW = Math.max(2, cropW - 1);
      if (cropH % 2 !== 0) cropH = Math.max(2, cropH - 1);
      if (cropX % 2 !== 0) cropX = Math.max(0, cropX - 1);
      if (cropY % 2 !== 0) cropY = Math.max(0, cropY - 1);

      console.log(`[Video Crop] Cropping ${inputPath} to ${outputPath} (crop=${cropW}:${cropH}:${cropX}:${cropY})`);

      const { execa } = await import('execa');
      // Run FFMPEG
      await execa('ffmpeg', [
        '-y',
        '-i', inputPath,
        '-vf', `crop=${cropW}:${cropH}:${cropX}:${cropY}`,
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-crf', '20',
        '-c:a', 'copy',
        outputPath
      ]);

      // Generate Thumbnail
      const targetThumbname = targetFilename.replace(/\.[^/.]+$/, ".jpg");
      const thumbPath = path.join(userVideoThumbDir, targetThumbname);
      try {
        await execa('ffmpeg', [
          '-ss', '00:00:01.000',
          '-i', outputPath,
          '-vframes', '1',
          '-q:v', '2',
          '-y',
          thumbPath
        ]);
        console.log(`[Video Crop] Generated thumbnail at: ${thumbPath}`);
      } catch (thumbErr: any) {
        console.error('[Video Crop] Thumbnail generation error:', thumbErr.message);
      }

      // Log asset to db
      const relativePath = `${user.id}/${targetFilename}`;
      
      // Determine groupId (use provided groupId, or fetch from original, or null)
      let targetGroupId = null;
      if (groupId !== undefined && groupId !== null) {
        targetGroupId = parseInt(groupId, 10);
      } else {
        // Find from original asset
        const origPath1 = videoPath;
        const origPath2 = videoPath.replace(/\//g, '\\');
        const origAsset = db.prepare('SELECT group_id FROM assets WHERE (file_path = ? OR file_path = ?) AND type = ?').get(origPath1, origPath2, 'video') as any;
        if (origAsset && origAsset.group_id !== null) {
          targetGroupId = origAsset.group_id;
        }
      }

      db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path, group_id) VALUES (?, ?, ?, ?)')
        .run(user.id, 'video', relativePath, targetGroupId);

      res.json({
        success: true,
        message: '视频裁剪成功！',
        filename: targetFilename,
        relativePath
      });
    } catch (err: any) {
      console.error('[Video Crop] Failed to crop video:', err);
      res.status(500).json({ error: err.message || '裁剪视频失败，请重试' });
    }
  });

  // Change background music of a downloaded video using ffmpeg
  app.post('/api/videos/change-bgm', requireAuth, checkAccess, async (req: any, res) => {
    const user = req.session.user;
    const { videoPath, bgmName, muteOriginal, groupId } = req.body;

    if (!videoPath) return res.status(400).json({ error: 'Video path required' });

    // Input path
    const inputPath = path.join(videoDownloadDir, videoPath);
    if (!fs.existsSync(inputPath)) {
      return res.status(404).json({ error: '原视频文件不存在' });
    }

    try {
      const userVideoDownloadDir = path.join(videoDownloadDir, user.id.toString());
      const userVideoThumbDir = path.join(videoThumbDir, user.id.toString());

      if (!fs.existsSync(userVideoDownloadDir)) fs.mkdirSync(userVideoDownloadDir, { recursive: true });
      if (!fs.existsSync(userVideoThumbDir)) fs.mkdirSync(userVideoThumbDir, { recursive: true });

      // Generate a new safe filename
      const ext = path.extname(videoPath) || '.mp4';
      const targetFilename = `bgm_${Date.now()}_${Math.floor(Math.random() * 1000)}${ext}`;
      const outputPath = path.join(userVideoDownloadDir, targetFilename);

      const { execa } = await import('execa');

      let hasBgm = false;
      let targetBgmPath = "";
      if (bgmName && bgmName !== 'none' && bgmName !== '') {
        targetBgmPath = path.join(bgmDir, bgmName);
        if (fs.existsSync(targetBgmPath)) {
          hasBgm = true;
        }
      }

      console.log(`[Video BGM] Changing BGM of ${inputPath} to ${outputPath} (bgmName=${bgmName}, muteOriginal=${muteOriginal})`);

      if (muteOriginal) {
        if (hasBgm) {
          // Case: Mute original + Add BGM
          await execa('ffmpeg', [
            '-y',
            '-i', inputPath,
            '-i', targetBgmPath,
            '-map', '0:v:0',
            '-map', '1:a:0',
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-shortest',
            outputPath
          ]);
        } else {
          // Case: Mute original + No BGM
          await execa('ffmpeg', [
            '-y',
            '-i', inputPath,
            '-an',
            '-c:v', 'copy',
            outputPath
          ]);
        }
      } else {
        if (hasBgm) {
          // Case: Keep original + Add BGM (Mix)
          try {
            await execa('ffmpeg', [
              '-y',
              '-i', inputPath,
              '-i', targetBgmPath,
              '-filter_complex', '[0:a][1:a]amix=inputs=2:duration=first[a]',
              '-map', '0:v:0',
              '-map', '[a]',
              '-c:v', 'copy',
              '-c:a', 'aac',
              '-shortest',
              outputPath
            ]);
          } catch (mixErr: any) {
            console.warn('[Video BGM] Failed to mix original audio, likely no audio track. Falling back to BGM-only replacement:', mixErr.message);
            // Fallback: Replace original audio with BGM (same as muteOriginal=true)
            await execa('ffmpeg', [
              '-y',
              '-i', inputPath,
              '-i', targetBgmPath,
              '-map', '0:v:0',
              '-map', '1:a:0',
              '-c:v', 'copy',
              '-c:a', 'aac',
              '-shortest',
              outputPath
            ]);
          }
        } else {
          // Case: Keep original + No BGM (Just copy)
          await execa('ffmpeg', [
            '-y',
            '-i', inputPath,
            '-c', 'copy',
            outputPath
          ]);
        }
      }

      // Generate Thumbnail
      const targetThumbname = targetFilename.replace(/\.[^/.]+$/, ".jpg");
      const thumbPath = path.join(userVideoThumbDir, targetThumbname);
      try {
        await execa('ffmpeg', [
          '-ss', '00:00:01.000',
          '-i', outputPath,
          '-vframes', '1',
          '-q:v', '2',
          '-y',
          thumbPath
        ]);
        console.log(`[Video BGM] Generated thumbnail at: ${thumbPath}`);
      } catch (thumbErr: any) {
        console.error('[Video BGM] Thumbnail generation error:', thumbErr.message);
      }

      // Log asset to db
      const relativePath = `${user.id}/${targetFilename}`;
      
      // Determine groupId
      let targetGroupId = null;
      if (groupId !== undefined && groupId !== null) {
        targetGroupId = parseInt(groupId, 10);
      } else {
        const origPath1 = videoPath;
        const origPath2 = videoPath.replace(/\//g, '\\');
        const origAsset = db.prepare('SELECT group_id FROM assets WHERE (file_path = ? OR file_path = ?) AND type = ?').get(origPath1, origPath2, 'video') as any;
        if (origAsset && origAsset.group_id !== null) {
          targetGroupId = origAsset.group_id;
        }
      }

      db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path, group_id) VALUES (?, ?, ?, ?)')
        .run(user.id, 'video', relativePath, targetGroupId);

      res.json({
        success: true,
        message: '更换背景音乐成功！',
        filename: targetFilename,
        relativePath
      });
    } catch (err: any) {
      console.error('[Video BGM] Failed to change bgm:', err);
      res.status(500).json({ error: err.message || '更换背景音乐失败，请重试' });
    }
  });

  // Save Xiaohongshu metadata for a video
  app.post('/api/videos/xhs', requireAuth, checkAccess, (req: any, res) => {
    const { videoPath, taskData } = req.body;
    if (!videoPath) return res.status(400).json({ error: 'Video path required' });

    try {
      if (taskData.xhsCoverImage && taskData.xhsCoverImage.startsWith('data:image')) {
        const matches = taskData.xhsCoverImage.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
        if (matches) {
          const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
          const base64Data = matches[2];
          const filename = `ref_xhs_cover_${Date.now()}_${Math.floor(Math.random()*10000)}.${ext}`;
          
          const userUploadsDir = path.join(getUserStoragePath(req, uploadsDir));
          if (!fs.existsSync(userUploadsDir)) fs.mkdirSync(userUploadsDir, { recursive: true });

          const relativePath = path.join(req.session.user.id.toString(), filename);
          fs.writeFileSync(path.join(userUploadsDir, filename), base64Data, 'base64');
          try { db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path) VALUES (?, ?, ?)').run(req.session.user.id, 'upload', `uploads/${relativePath}`); } catch(e) {}
          taskData.xhsCoverImage = `/uploads/${req.session.user.id}/${filename}`;
        }
      }

      const dbPath1 = videoPath;
      const dbPath2 = videoPath.replace(/\//g, '\\');
      const dbPath3 = 'downloads/videos/' + videoPath;
      const dbPath4 = dbPath3.replace(/\//g, '\\');
      
      let asset = db.prepare('SELECT * FROM assets WHERE file_path = ? OR file_path = ? OR file_path = ? OR file_path = ?').get(dbPath1, dbPath2, dbPath3, dbPath4) as any;
      
      if (!asset) {
        const cleanPath = videoPath.replace(/\\/g, '/');
        const fileName = cleanPath.split('/').pop() || '';
        if (fileName) {
          asset = db.prepare("SELECT * FROM assets WHERE type = 'video' AND (file_path LIKE ? OR file_path LIKE ?)").get(`%/${fileName}`, `%\\${fileName}`) as any;
        }
      }
      
      if (!asset) return res.status(404).json({ error: 'Video not found' });
      
      let jobId = asset.job_id;
      if (!jobId) {
        jobId = Date.now().toString() + Math.floor(Math.random()*1000);
        db.prepare('INSERT INTO tasks (id, type, status, data, user_id, retry_count) VALUES (?, ?, ?, ?, ?, ?)').run(jobId, 'video_generation', 'completed', JSON.stringify(taskData), asset.user_id, 0);
        db.prepare('UPDATE assets SET job_id = ? WHERE id = ?').run(jobId, asset.id);
      } else {
        const taskRow = db.prepare('SELECT data FROM tasks WHERE id = ?').get(jobId) as any;
        if (!taskRow) {
          db.prepare('INSERT INTO tasks (id, type, status, data, user_id, retry_count) VALUES (?, ?, ?, ?, ?, ?)').run(jobId, 'video_generation', 'completed', JSON.stringify(taskData), asset.user_id, 0);
        } else {
          let existingData = {};
          if (taskRow.data) {
            try { existingData = JSON.parse(taskRow.data); } catch(e) {}
          }
          const newData = { ...existingData, ...taskData };
          db.prepare('UPDATE tasks SET data = ? WHERE id = ?').run(JSON.stringify(newData), jobId);
        }
      }
      
      res.json({ success: true, jobId, coverImage: taskData.xhsCoverImage });
    } catch (err) {
      console.error('Failed to save XHS data:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Pack and download Xiaohongshu notes: video, copy, and cover image in a single ZIP
  app.post('/api/videos/xhs/download-package', requireAuth, checkAccess, async (req: any, res) => {
    const { videoPath, coverPath, title, content, tags } = req.body;
    if (!videoPath) {
      return res.status(400).json({ error: '必须指定视频路径' });
    }

    try {
      // Helper function to recursively find a file within a directory tree
      const findFileRecursive = (base: string, targetName: string): string => {
        if (!fs.existsSync(base)) return '';
        const items = fs.readdirSync(base);
        for (const item of items) {
          const full = path.join(base, item);
          try {
            if (fs.statSync(full).isDirectory()) {
              const found = findFileRecursive(full, targetName);
              if (found) return found;
            } else {
              if (item === targetName) {
                return full;
              }
            }
          } catch (e) {
            // ignore permission errors, etc.
          }
        }
        return '';
      };

      // 1. Add video file
      let fullVideoPath = '';
      const cleanVideo = videoPath.split('?')[0];
      const folderName = path.basename(cleanVideo, path.extname(cleanVideo)) || '小红书笔记资源';
      
      console.log(`📦 [XHS Pack] Resolving videoPath: "${videoPath}" (clean: "${cleanVideo}"), folderName: "${folderName}"`);

      // Try absolute or relative resolution strategies
      if (cleanVideo.startsWith('/downloads/')) {
        fullVideoPath = path.join(downloadDir, cleanVideo.substring('/downloads/'.length));
      } else if (cleanVideo.startsWith('/uploads/')) {
        fullVideoPath = path.join(uploadsDir, cleanVideo.substring('/uploads/'.length));
      } else if (cleanVideo.startsWith('downloads/')) {
        fullVideoPath = path.join(downloadDir, cleanVideo.substring('downloads/'.length));
      } else if (cleanVideo.startsWith('uploads/')) {
        fullVideoPath = path.join(uploadsDir, cleanVideo.substring('uploads/'.length));
      } else {
        // Try direct combinations of sub-paths or users structure
        const pathsToTry = [
          path.join(videoDownloadDir, cleanVideo),
          path.join(downloadDir, cleanVideo),
          path.join(uploadsDir, cleanVideo),
          path.join(videoDownloadDir, path.basename(cleanVideo)),
          path.join(downloadDir, path.basename(cleanVideo)),
          path.join(uploadsDir, path.basename(cleanVideo)),
        ];

        for (const p of pathsToTry) {
          if (fs.existsSync(p)) {
            fullVideoPath = p;
            break;
          }
        }

        // If still not found, do a robust recursive search in videoDownloadDir and downloadDir
        if (!fullVideoPath || !fs.existsSync(fullVideoPath)) {
          const baseName = path.basename(cleanVideo);
          console.log(`🔍 [XHS Pack] Video file not found via direct paths. Searching recursively for "${baseName}"...`);
          
          let foundPath = findFileRecursive(videoDownloadDir, baseName);
          if (!foundPath) foundPath = findFileRecursive(downloadDir, baseName);
          if (!foundPath) foundPath = findFileRecursive(uploadsDir, baseName);

          if (foundPath) {
            fullVideoPath = foundPath;
            console.log(`🎯 [XHS Pack] Found video file recursively at: "${fullVideoPath}"`);
          }
        }
      }

      let videoExists = false;
      if (fullVideoPath && fs.existsSync(fullVideoPath)) {
        console.log(`✅ [XHS Pack] Video verified at: "${fullVideoPath}"`);
        videoExists = true;
      } else {
        console.warn(`❌ [XHS Pack] Video NOT found anywhere: "${videoPath}"`);
      }

      // 2. Add cover image
      let coverExists = false;
      let fullCoverPath = '';
      let coverBase64Buffer: Buffer | null = null;
      let coverBase64Ext = '';

      if (coverPath) {
        console.log(`📸 [XHS Pack] Resolving coverPath: "${coverPath}"`);
        if (coverPath.startsWith('data:image')) {
          const matches = coverPath.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
          if (matches) {
            coverBase64Ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
            coverBase64Buffer = Buffer.from(matches[2], 'base64');
            coverExists = true;
            console.log(`✅ [XHS Pack] Base64 Cover added successfully.`);
          }
        } else {
          const cleanCover = coverPath.split('?')[0];
          
          if (cleanCover.startsWith('/downloads/')) {
            fullCoverPath = path.join(downloadDir, cleanCover.substring('/downloads/'.length));
          } else if (cleanCover.startsWith('/uploads/')) {
            fullCoverPath = path.join(uploadsDir, cleanCover.substring('/uploads/'.length));
          } else if (cleanCover.startsWith('downloads/')) {
            fullCoverPath = path.join(downloadDir, cleanCover.substring('downloads/'.length));
          } else if (cleanCover.startsWith('uploads/')) {
            fullCoverPath = path.join(uploadsDir, cleanCover.substring('uploads/'.length));
          } else {
            const pathsToTry = [
              path.join(downloadDir, cleanCover),
              path.join(uploadsDir, cleanCover),
              path.join(downloadDir, path.basename(cleanCover)),
              path.join(uploadsDir, path.basename(cleanCover)),
            ];

            for (const p of pathsToTry) {
              if (fs.existsSync(p)) {
                fullCoverPath = p;
                break;
              }
            }

            if (!fullCoverPath || !fs.existsSync(fullCoverPath)) {
              const baseName = path.basename(cleanCover);
              console.log(`🔍 [XHS Pack] Cover image not found via direct paths. Searching recursively for "${baseName}"...`);
              
              let foundPath = findFileRecursive(downloadDir, baseName);
              if (!foundPath) foundPath = findFileRecursive(uploadsDir, baseName);

              if (foundPath) {
                fullCoverPath = foundPath;
                console.log(`🎯 [XHS Pack] Found cover image recursively at: "${fullCoverPath}"`);
              }
            }
          }

          if (fullCoverPath && fs.existsSync(fullCoverPath)) {
            console.log(`✅ [XHS Pack] Cover image verified at: "${fullCoverPath}"`);
            coverExists = true;
          } else {
            console.warn(`❌ [XHS Pack] Cover image NOT found anywhere: "${coverPath}"`);
          }
        }
      }

      // 3. Add copy content txt file (文案及标题)
      let formattedTags = '';
      if (tags) {
        const parsedTags = tags
          .split(/[\s,#，]+/)
          .map((t: string) => t.trim())
          .filter((t: string) => t.length > 0)
          .map((t: string) => t.startsWith('#') ? t : `#${t}`)
          .join('  ');
        if (parsedTags) {
          formattedTags = '\n\n' + parsedTags;
        }
      }

      const txtContent = `【小红书笔记标题】
${title || ''}

【小红书笔记正文】
${content || ''}${formattedTags}
`;
      const txtBuffer = Buffer.from(txtContent, 'utf-8');

      if (!videoExists && !coverExists) {
        return res.status(404).json({ error: '未找到任何可打包的文件资源' });
      }

      const tempFilename = `xhs_package_${Date.now()}_${Math.random().toString(36).substring(2, 10)}.zip`;
      const tempFilePath = path.join(tempZipsDir, tempFilename);

      console.log(`[XHS Pack] Writing temporary zip package to: ${tempFilePath}`);
      const output = fs.createWriteStream(tempFilePath);
      const archive = new ZipArchive({ zlib: { level: 0 } });
      archive.pipe(output);

      await new Promise<void>((resolve, reject) => {
        output.on('close', () => {
          console.log(`[XHS Pack] Archive closed successfully: ${tempFilePath} (${archive.pointer()} bytes)`);
          resolve();
        });

        archive.on('error', (archiveErr) => {
          console.error('[XHS Pack] Archive error:', archiveErr);
          reject(archiveErr);
        });

        output.on('error', (writeErr) => {
          console.error('[XHS Pack] WriteStream error:', writeErr);
          reject(writeErr);
        });

        if (videoExists) {
          const videoExt = path.extname(fullVideoPath) || '.mp4';
          const videoFileName = `小红书视频_${Date.now()}${videoExt}`;
          archive.file(fullVideoPath, { name: `${folderName}/${videoFileName}` });
        }

        if (coverExists) {
          if (coverBase64Buffer) {
            archive.append(coverBase64Buffer, { name: `${folderName}/小红书封面_${Date.now()}.${coverBase64Ext}` });
          } else {
            const imgExt = path.extname(fullCoverPath) || '.jpg';
            const coverFileName = `小红书封面_${Date.now()}${imgExt}`;
            archive.file(fullCoverPath, { name: `${folderName}/${coverFileName}` });
          }
        }

        archive.append(txtBuffer, { name: `${folderName}/小红书文案与标题.txt` });

        console.log('[XHS Pack] Finalizing archive...');
        archive.finalize();
      });

      res.json({
        success: true,
        downloadUrl: `/api/videos/xhs/download-zip?file=${tempFilename}&name=${encodeURIComponent(`xhs_package_${Date.now()}.zip`)}`
      });

    } catch (err: any) {
      console.error('Failed to package xhs resources:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: `打包失败: ${err.message || err}` });
      }
    }
  });

  // Batch pack and download Xiaohongshu notes for selected videos
  app.post('/api/videos/xhs/download-batch', requireAuth, checkAccess, async (req: any, res) => {
    const { videoPaths } = req.body;
    if (!videoPaths || !Array.isArray(videoPaths) || videoPaths.length === 0) {
      return res.status(400).json({ error: '必须选择至少一个视频进行打包下载' });
    }

    try {
      const tempFilename = `xhs_batch_${Date.now()}_${Math.random().toString(36).substring(2, 10)}.zip`;
      const tempFilePath = path.join(tempZipsDir, tempFilename);

      console.log(`📦 [XHS Batch Pack] Writing batch zip package to: ${tempFilePath}`);
      const output = fs.createWriteStream(tempFilePath);
      const archive = new ZipArchive({ zlib: { level: 0 } });
      archive.pipe(output);

      let totalAdded = 0;

      // Helper function to recursively find a file within a directory tree
      const findFileRecursive = (base: string, targetName: string): string => {
        if (!fs.existsSync(base)) return '';
        const items = fs.readdirSync(base);
        for (const item of items) {
          const full = path.join(base, item);
          try {
            if (fs.statSync(full).isDirectory()) {
              const found = findFileRecursive(full, targetName);
              if (found) return found;
            } else {
              if (item === targetName) {
                return full;
              }
            }
          } catch (e) {
            // ignore
          }
        }
        return '';
      };

      const zipPromise = new Promise<void>((resolve, reject) => {
        output.on('close', () => {
          resolve();
        });
        archive.on('error', (err) => {
          reject(err);
        });
        output.on('error', (err) => {
          reject(err);
        });
      });

      for (let i = 0; i < videoPaths.length; i++) {
        const videoPath = videoPaths[i];
        const dbPath1 = videoPath;
        const dbPath2 = videoPath.replace(/\//g, '\\');
        const dbPath3 = 'downloads/videos/' + videoPath;
        const dbPath4 = dbPath3.replace(/\//g, '\\');
        
        // Look up in database using a highly robust search strategy that covers all path formats
        let asset = db.prepare(`
          SELECT assets.*, tasks.data AS task_data 
          FROM assets 
          LEFT JOIN tasks ON assets.job_id = tasks.id 
          WHERE assets.file_path = ? OR assets.file_path = ? OR assets.file_path = ? OR assets.file_path = ?
        `).get(dbPath1, dbPath2, dbPath3, dbPath4) as any;

        // If not found by direct paths, try falling back to matching by the filename suffix
        const cleanPath = videoPath.replace(/\\/g, '/');
        const fileName = cleanPath.split('/').pop() || '';
        if (!asset && fileName) {
          asset = db.prepare(`
            SELECT assets.*, tasks.data AS task_data 
            FROM assets 
            LEFT JOIN tasks ON assets.job_id = tasks.id 
            WHERE assets.type = 'video' AND (
              assets.file_path LIKE ? OR 
              assets.file_path LIKE ?
            )
          `).get(`%/${fileName}`, `%\\${fileName}`) as any;
        }
        
        let title = '';
        let content = '';
        let tags = '';
        let coverPath = '';

        if (asset && asset.task_data) {
          try {
            const taskData = JSON.parse(asset.task_data);
            title = taskData.xhsTitle || '';
            // Supports both xhsBody (standard) and xhsContent (legacy fallback)
            content = taskData.xhsBody || taskData.xhsContent || '';
            tags = taskData.xhsTags || '';
            coverPath = taskData.xhsCoverImage || '';
          } catch (e) {}
        }

        // Resolve video path
        let fullVideoPath = '';
        const cleanVideo = videoPath.split('?')[0];
        
        if (cleanVideo.startsWith('/downloads/')) {
          fullVideoPath = path.join(downloadDir, cleanVideo.substring('/downloads/'.length));
        } else if (cleanVideo.startsWith('/uploads/')) {
          fullVideoPath = path.join(uploadsDir, cleanVideo.substring('/uploads/'.length));
        } else if (cleanVideo.startsWith('downloads/')) {
          fullVideoPath = path.join(downloadDir, cleanVideo.substring('downloads/'.length));
        } else if (cleanVideo.startsWith('uploads/')) {
          fullVideoPath = path.join(uploadsDir, cleanVideo.substring('uploads/'.length));
        } else {
          const pathsToTry = [
            path.join(videoDownloadDir, cleanVideo),
            path.join(downloadDir, cleanVideo),
            path.join(uploadsDir, cleanVideo),
            path.join(videoDownloadDir, path.basename(cleanVideo)),
            path.join(downloadDir, path.basename(cleanVideo)),
            path.join(uploadsDir, path.basename(cleanVideo)),
          ];

          for (const p of pathsToTry) {
            if (fs.existsSync(p)) {
              fullVideoPath = p;
              break;
            }
          }

          if (!fullVideoPath || !fs.existsSync(fullVideoPath)) {
            const baseName = path.basename(cleanVideo);
            let foundPath = findFileRecursive(videoDownloadDir, baseName);
            if (!foundPath) foundPath = findFileRecursive(downloadDir, baseName);
            if (!foundPath) foundPath = findFileRecursive(uploadsDir, baseName);

            if (foundPath) {
              fullVideoPath = foundPath;
            }
          }
        }

        const videoExists = fullVideoPath && fs.existsSync(fullVideoPath);
        
        // Determine folder name for this note in the ZIP
        const origBasename = path.basename(cleanVideo, path.extname(cleanVideo));
        const sanitizedTitle = (title || origBasename).replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, '_').substring(0, 30);
        const subfolderName = `${i + 1}_${sanitizedTitle}`;

        if (videoExists) {
          const videoExt = path.extname(fullVideoPath) || '.mp4';
          archive.file(fullVideoPath, { name: `${subfolderName}/视频_${origBasename}${videoExt}` });
          totalAdded++;
        }

        // Resolve cover path
        let coverExists = false;
        let fullCoverPath = '';
        let coverBase64Buffer: Buffer | null = null;
        let coverBase64Ext = '';

        if (coverPath) {
          if (coverPath.startsWith('data:image')) {
            const matches = coverPath.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
            if (matches) {
              coverBase64Ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
              coverBase64Buffer = Buffer.from(matches[2], 'base64');
              coverExists = true;
            }
          } else {
            const cleanCover = coverPath.split('?')[0];
            
            if (cleanCover.startsWith('/downloads/')) {
              fullCoverPath = path.join(downloadDir, cleanCover.substring('/downloads/'.length));
            } else if (cleanCover.startsWith('/uploads/')) {
              fullCoverPath = path.join(uploadsDir, cleanCover.substring('/uploads/'.length));
            } else if (cleanCover.startsWith('downloads/')) {
              fullCoverPath = path.join(downloadDir, cleanCover.substring('downloads/'.length));
            } else if (cleanCover.startsWith('uploads/')) {
              fullCoverPath = path.join(uploadsDir, cleanCover.substring('uploads/'.length));
            } else {
              const pathsToTry = [
                path.join(downloadDir, cleanCover),
                path.join(uploadsDir, cleanCover),
                path.join(downloadDir, path.basename(cleanCover)),
                path.join(uploadsDir, path.basename(cleanCover)),
              ];

              for (const p of pathsToTry) {
                if (fs.existsSync(p)) {
                  fullCoverPath = p;
                  break;
                }
              }

              if (!fullCoverPath || !fs.existsSync(fullCoverPath)) {
                const baseName = path.basename(cleanCover);
                let foundPath = findFileRecursive(downloadDir, baseName);
                if (!foundPath) foundPath = findFileRecursive(uploadsDir, baseName);
                if (foundPath) {
                  fullCoverPath = foundPath;
                }
              }
            }

            if (fullCoverPath && fs.existsSync(fullCoverPath)) {
              coverExists = true;
            }
          }
        }

        if (coverExists) {
          if (coverBase64Buffer) {
            archive.append(coverBase64Buffer, { name: `${subfolderName}/小红书封面.${coverBase64Ext}` });
          } else {
            const imgExt = path.extname(fullCoverPath) || '.jpg';
            archive.file(fullCoverPath, { name: `${subfolderName}/小红书封面${imgExt}` });
          }
          totalAdded++;
        }

        // Add TXT file
        let formattedTags = '';
        if (tags) {
          const parsedTags = tags
            .split(/[\s,#，]+/)
            .map((t: string) => t.trim())
            .filter((t: string) => t.length > 0)
            .map((t: string) => t.startsWith('#') ? t : `#${t}`)
            .join('  ');
          if (parsedTags) {
            formattedTags = '\n\n' + parsedTags;
          }
        }

        const txtContent = `【小红书笔记标题】
${title || '（暂无标题）'}

【小红书笔记正文】
${content || '（暂无正文）'}${formattedTags}
`;
        const txtBuffer = Buffer.from(txtContent, 'utf-8');
        archive.append(txtBuffer, { name: `${subfolderName}/小红书文案与标题.txt` });
        totalAdded++;
      }

      if (totalAdded === 0) {
        archive.abort();
        return res.status(404).json({ error: '没有找到任何视频或文件资源可以打包' });
      }

      archive.finalize();
      await zipPromise;

      res.json({
        success: true,
        downloadUrl: `/api/videos/xhs/download-zip?file=${tempFilename}&name=${encodeURIComponent(`xhs_batch_download_${Date.now()}.zip`)}`
      });

    } catch (err: any) {
      console.error('Failed to package batch videos:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: `批量打包失败: ${err.message || err}` });
      }
    }
  });

  // Download the pre-packaged zip and delete it after downloading
  app.get('/api/videos/xhs/download-zip', requireAuth, checkAccess, (req: any, res) => {
    const { file, name } = req.query;
    if (!file) {
      return res.status(400).json({ error: '缺少参数 file' });
    }

    const safeFilename = path.basename(file);
    const filePath = path.join(tempZipsDir, safeFilename);

    if (!fs.existsSync(filePath)) {
      return res.status(404).send('该打包文件不存在或已被下载，请重新打包。');
    }

    const downloadName = name ? path.basename(name) : `xhs_package_${Date.now()}.zip`;

    res.download(filePath, downloadName, (err) => {
      if (err) {
        console.error('[XHS Pack] Error sending file:', err);
      }
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          console.log('[XHS Pack] Cleaned up temporary zip after send:', filePath);
        }
      } catch (unlinkErr) {
        console.error('[XHS Pack] Error unlinking file:', unlinkErr);
      }
    });
  });

  // Schedule or Publish a Xiaohongshu Note
  app.post('/api/videos/xhs/publish', requireAuth, checkAccess, async (req: any, res) => {
    const { videoPath, coverPath, title, content, tags, scheduledAt, isDraft } = req.body;
    const user = req.session.user;
    if (!videoPath) return res.status(400).json({ error: '请指定视频路径' });

    try {
      let finalCoverPath = coverPath;
      if (!finalCoverPath) {
        try {
          const dbPath1 = videoPath;
          const dbPath2 = videoPath.replace(/\//g, '\\');
          const dbPath3 = 'downloads/videos/' + videoPath;
          const dbPath4 = dbPath3.replace(/\//g, '\\');
          
          let asset = db.prepare('SELECT * FROM assets WHERE file_path = ? OR file_path = ? OR file_path = ? OR file_path = ?').get(dbPath1, dbPath2, dbPath3, dbPath4) as any;
          
          if (!asset) {
            const cleanPath = videoPath.replace(/\\/g, '/');
            const fileName = cleanPath.split('/').pop() || '';
            if (fileName) {
              asset = db.prepare("SELECT * FROM assets WHERE type = 'video' AND (file_path LIKE ? OR file_path LIKE ?)").get(`%/${fileName}`, `%\\${fileName}`) as any;
            }
          }
          if (asset && asset.job_id) {
            const taskRow = db.prepare('SELECT data FROM tasks WHERE id = ?').get(asset.job_id) as any;
            if (taskRow && taskRow.data) {
              const data = JSON.parse(taskRow.data);
              if (data.storyboards && Array.isArray(data.storyboards) && data.storyboards.length > 0) {
                finalCoverPath = data.storyboards[0].image;
              }
            }
          }
        } catch (e) {
          console.error('Failed to get database fallback cover path:', e);
        }
      }

      const finalIsDraft = isDraft ? 1 : 0;
      const finalScheduledAt = finalIsDraft ? null : (scheduledAt || null);

      const result = db.prepare(`
        INSERT INTO xhs_notes (user_id, video_path, cover_path, title, content, tags, scheduled_at, is_draft, publish_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(user.id, videoPath, finalCoverPath || null, title || null, content || null, tags || null, finalScheduledAt, finalIsDraft, 'pending');

      const noteId = result.lastInsertRowid as number;

      // If scheduledAt is null or empty, publish immediately in the background
      if (!finalScheduledAt) {
        executeXhsPublish(noteId).catch(err => {
          console.error(`Error executing immediate publish for note ${noteId}:`, err);
        });
      }

      res.json({ success: true, noteId, scheduled: !!scheduledAt });
    } catch (err: any) {
      console.error('Failed to schedule/publish XHS note:', err);
      res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  // Get all Xiaohongshu Note Publishing Summaries
  app.get('/api/xhs-notes', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    let query = 'SELECT xhs_notes.*, users.username FROM xhs_notes LEFT JOIN users ON xhs_notes.user_id = users.id';
    const params: any[] = [];

    if (user.role !== 'admin') {
      query += ' WHERE xhs_notes.user_id = ?';
      params.push(user.id);
    }

    query += ' ORDER BY xhs_notes.created_at DESC';

    try {
      const rows = db.prepare(query).all(...params);
      res.json(rows);
    } catch (err: any) {
      console.error('Failed to query xhs notes summaries:', err);
      res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  // Delete an XHS Note record from summary
  app.post('/api/xhs-notes/delete', requireAuth, checkAccess, (req: any, res) => {
    const { id } = req.body;
    const user = req.session.user;
    if (!id) return res.status(400).json({ error: 'Missing note ID' });

    try {
      if (user.role === 'admin') {
        db.prepare('DELETE FROM xhs_notes WHERE id = ?').run(id);
      } else {
        db.prepare('DELETE FROM xhs_notes WHERE id = ? AND user_id = ?').run(id, user.id);
      }
      res.json({ success: true });
    } catch (err: any) {
      console.error('Failed to delete note record:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Update an XHS Note record (title, content, tags, scheduled_at, publish_url, is_draft)
  app.post('/api/xhs-notes/update', requireAuth, checkAccess, (req: any, res) => {
    const { id, title, content, tags, scheduledAt, publishUrl, isDraft } = req.body;
    const user = req.session.user;
    if (!id) return res.status(400).json({ error: 'Missing note ID' });

    try {
      const finalIsDraft = isDraft ? 1 : 0;
      const finalScheduledAt = finalIsDraft ? null : (scheduledAt || null);

      let runResult;
      if (user.role === 'admin') {
        runResult = db.prepare(`
          UPDATE xhs_notes 
          SET title = ?, content = ?, tags = ?, scheduled_at = ?, is_draft = ?, publish_url = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(title || null, content || null, tags || null, finalScheduledAt, finalIsDraft, publishUrl || null, id);
      } else {
        runResult = db.prepare(`
          UPDATE xhs_notes 
          SET title = ?, content = ?, tags = ?, scheduled_at = ?, is_draft = ?, publish_url = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND user_id = ?
        `).run(title || null, content || null, tags || null, finalScheduledAt, finalIsDraft, publishUrl || null, id, user.id);
      }
      
      if (runResult.changes === 0) {
        return res.status(404).json({ error: '未找到该笔记或无权修改' });
      }

      res.json({ success: true });
    } catch (err: any) {
      console.error('Failed to update note record:', err);
      res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  // Get publishing status (polling endpoint for immediate publishing)
  app.get('/api/videos/xhs/publish/status/:id', requireAuth, checkAccess, (req: any, res) => {
    const noteId = parseInt(req.params.id, 10);
    if (isNaN(noteId)) return res.status(400).json({ error: 'Invalid ID' });

    const cachedProgress = xhsProgressMap.get(noteId);
    if (cachedProgress) {
      res.json(cachedProgress);
    } else {
      try {
        const row = db.prepare('SELECT publish_status, error_message FROM xhs_notes WHERE id = ?').get(noteId) as any;
        if (row) {
          res.json({
            id: noteId,
            status: row.publish_status,
            progress: row.publish_status === 'success' ? 100 : 0,
            message: row.publish_status === 'success' ? '发布成功' : (row.publish_status === 'failed' ? `发布失败: ${row.error_message}` : '排队中/定时任务')
          });
        } else {
          res.status(404).json({ error: '未找到发布记录' });
        }
      } catch (e: any) {
        res.status(500).json({ error: e.message });
      }
    }
  });

  function extractJSON(text: string): any {
    const cleaned = text.trim();
    
    // 1. 尝试直接解析
    try {
      return JSON.parse(cleaned);
    } catch (e) {}

    // 2. 尝试提取 Markdown json 代码块包裹
    const markdownRegex = /```(?:json|JSON)?\s*([\s\S]*?)\s*```/;
    const match = cleaned.match(markdownRegex);
    if (match) {
      const blockContent = match[1].trim();
      try {
        return JSON.parse(blockContent);
      } catch (e) {}
    }

    // 3. 寻找最外层的 { 和 } 括号
    const firstOpen = cleaned.indexOf('{');
    const lastClose = cleaned.lastIndexOf('}');
    if (firstOpen !== -1 && lastClose !== -1 && lastClose > firstOpen) {
      const jsonCandidate = cleaned.substring(firstOpen, lastClose + 1);
      try {
        return JSON.parse(jsonCandidate);
      } catch (e) {}

      // 4. 清理末尾多余逗号后重试
      let fuzzyClean = jsonCandidate.trim();
      fuzzyClean = fuzzyClean.replace(/,\s*([\]}])/g, '$1');
      try {
        return JSON.parse(fuzzyClean);
      } catch (e) {}
    }

    // 5. 正则提取降级容错方案（当大模型未按规范输出 JSON，但通过自然语言包含了这些关键内容时，仍可容错转换）
    try {
      const xhsTitleMatch = text.match(/(?:xhsTitle|标题|Title)["'：\s]+([^"'\n]+)/i);
      const xhsTagsMatch = text.match(/(?:xhsTags|标签|话题|Tags)["'：\s]+([^"'\n]+)/i);
      
      let xhsBody = '';
      const bodyMatch = text.match(/(?:xhsBody|正文|内容|Body)["'：\s]+([\s\S]+?)(?=(?:"?xhsTags|标签|话题|Tags|$))/i);
      if (bodyMatch) {
        xhsBody = bodyMatch[1].trim();
        xhsBody = xhsBody.replace(/^["'\s]+|["'\s]+$/g, '');
      } else {
        xhsBody = text;
      }

      if (xhsTitleMatch) {
        return {
          xhsTitle: xhsTitleMatch[1].trim().replace(/^["'\s]+|["'\s]+$/g, ''),
          xhsBody: xhsBody,
          xhsTags: xhsTagsMatch ? xhsTagsMatch[1].trim().replace(/^["'\s]+|["'\s]+$/g, '') : "#话题"
        };
      }
    } catch (e) {}

    throw new Error("无法从回复中解析出具有标准结构的 JSON 文档。原始内容为: " + text);
  }

  async function generateWithGemini(promptText: string, imgData?: { data: string; mimeType: string }) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) {
      throw new Error("内置的 GEMINI_API_KEY 环境变量未设置（请在系统后台或 Key 容器中保存配置）。");
    }
    const ai = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });

    let contents: any = promptText;
    if (imgData) {
      contents = {
        parts: [
          {
            inlineData: {
              data: imgData.data,
              mimeType: imgData.mimeType
            }
          },
          {
            text: promptText
          }
        ]
      };
    }

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: contents,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            xhsTitle: {
              type: Type.STRING,
              description: "小红书爆款标题，不超过20个字"
            },
            xhsBody: {
              type: Type.STRING,
              description: "符合人设要求的小红书正文，不带广告、加微等引流用语"
            },
            xhsTags: {
              type: Type.STRING,
              description: "10个爆款话题标签，格式固定为：#话题1 #话题2 #话题3 #话题4 #话题5 #话题6 #话题7 #话题8 #话题9 #话题10，正好十个，空格隔开"
            }
          },
          required: ["xhsTitle", "xhsBody", "xhsTags"]
        }
      }
    });

    const resultText = response.text;
    if (!resultText) {
      throw new Error("Gemini API 返回了空内容。");
    }
    return extractJSON(resultText);
  }

  // Generate Xiaohongshu metadata using OpenCode API (MiniMax M3 model) with automatic Gemini fallback
  app.post('/api/videos/xhs/generate', requireAuth, checkAccess, async (req: any, res) => {
    const { storyboards, videoName, xhsCoverImage } = req.body;

    let coverUrl = xhsCoverImage;
    if (!coverUrl && storyboards && Array.isArray(storyboards) && storyboards.length > 0) {
      coverUrl = storyboards[0]?.image;
    }

    if (!coverUrl) {
      return res.status(400).json({ error: '请先上传或生成至少一个视频分镜，或先设置您的“小红书封面图”！本系统需要根据您的封面图片为您生成针对性的标题、正文与话题标签。' });
    }

    const imgData = getXhsCoverImageBase64(coverUrl);
    if (!imgData) {
      return res.status(400).json({ error: '未能成功读取您的封面图片，请尝试重新设置或重新上传封面图片。' });
    }

    // Read config robustly from multiple sources (SQLite DB, data/config.json, and root config.json)
    let openCodeApiKey = '';
    let openCodeApiUrl = '';
    let openCodeModel = '';
    let config: any = null;

    // Source 1: SQLite database system_config table (the most updated settings populated by UI)
    try {
      const configRow = db.prepare('SELECT value FROM system_config WHERE key = ?').get('app_config') as any;
      if (configRow && configRow.value) {
        config = JSON.parse(configRow.value);
        console.log("[AI-GEN] Loaded config from SQLite database system_config table successfully.");
      }
    } catch (e: any) {
      console.warn("[AI-GEN] Failed to read from SQLite database:", e.message);
    }
    
    // First, construct the prompt texts
    let storyboardTexts = '';
    if (storyboards && Array.isArray(storyboards) && storyboards.length > 0) {
      storyboardTexts = storyboards.map((s: any, idx: number) => {
        return `分镜 ${idx + 1}: ${s.text || '（无描述）'}`;
      }).join('\n');
    } else if (videoName) {
      storyboardTexts = `视频名称/场景内容: ${videoName}`;
    } else {
      storyboardTexts = `视频场景内容: 这是一个精美的创意视频作品`;
    }

    // Load prompt template from system settings (xhsPrompt)
    const xhsPromptTemplate = (config && config.xhsPrompt) ? config.xhsPrompt : defaultConfig.xhsPrompt;
    
    // Build the dynamic prompt with placeholders replaced
    let prompt = xhsPromptTemplate;
    if (prompt.includes('{storyboardTexts}')) {
      prompt = prompt.split('{storyboardTexts}').join(storyboardTexts);
    } else if (prompt.includes('${storyboardTexts}')) {
      prompt = prompt.split('${storyboardTexts}').join(storyboardTexts);
    } else {
      prompt = prompt + `\n\n视频分镜详情：\n${storyboardTexts}`;
    }

    // Source 2: data/config.json
    if (!config) {
      const dataConfigPath = path.join(__dirname, 'data', 'config.json');
      if (fs.existsSync(dataConfigPath)) {
        try {
          config = JSON.parse(fs.readFileSync(dataConfigPath, 'utf-8'));
          console.log("[AI-GEN] Loaded config from data/config.json successfully.");
        } catch (e) {}
      }
    }

    // Source 3: Root config.json
    if (!config) {
      const rootConfigPath = path.join(__dirname, 'config.json');
      if (fs.existsSync(rootConfigPath)) {
        try {
          config = JSON.parse(fs.readFileSync(rootConfigPath, 'utf-8'));
          console.log("[AI-GEN] Loaded config from root config.json successfully.");
        } catch (e) {}
      }
    }

    if (config) {
      openCodeApiKey = config.openCodeApiKey || '';
      openCodeApiUrl = config.openCodeApiUrl || '';
      openCodeModel = config.openCodeModel || '';
    }

    if (!openCodeApiKey) {
      console.log(`[AI-GEN] 未配置 OpenCode API Key，将尝试使用内置 Gemini 服务直接生成...`);
      try {
        const fallbackData = await generateWithGemini(prompt, imgData);
        return res.json({ success: true, ...fallbackData });
      } catch (geminiErr: any) {
        console.error(`[AI-GEN] Built-in Gemini call also failed:`, geminiErr);
        return res.status(400).json({ error: '请先在系统设置中的 [AI 大模型配置] 里设置您的大模型 API Key（密钥），或确保内置 Gemini API Key 有效。' });
      }
    }

    // Default API URL is https://opencode.ai/zen/go/v1
    let baseUrl = (openCodeApiUrl || 'https://opencode.ai/zen/go/v1').trim();
    if (baseUrl.endsWith('/')) {
      baseUrl = baseUrl.substring(0, baseUrl.length - 1);
    }

    // Default model is minimax-m3
    const actualModel = (openCodeModel || 'minimax-m3').trim();
    
    // Determine clean model name for protocol check (e.g. opencode-go/minimax-m3 -> minimax-m3)
    let cleanModel = actualModel;
    if (cleanModel.startsWith('opencode-go/')) {
      cleanModel = cleanModel.substring(12);
    }

    // Identify if it's Anthropic messages-format (e.g., minimax or qwen models from OpenCode documentation)
    const isAnthropicStyle = cleanModel.includes('minimax') || cleanModel.includes('qwen') || baseUrl.includes('/messages');

    // Clean up base URL to make sure we attach the correct suffix path
    let formattedBase = baseUrl;
    const completionsSuffix = '/chat/completions';
    const messagesSuffix = '/messages';

    if (formattedBase.endsWith(completionsSuffix)) {
      formattedBase = formattedBase.substring(0, formattedBase.length - completionsSuffix.length);
    } else if (formattedBase.endsWith(messagesSuffix)) {
      formattedBase = formattedBase.substring(0, formattedBase.length - messagesSuffix.length);
    }
    if (formattedBase.endsWith('/')) {
      formattedBase = formattedBase.substring(0, formattedBase.length - 1);
    }

    let apiEndpoint = '';
    let requestBody: any = {};

    if (isAnthropicStyle) {
      apiEndpoint = `${formattedBase}/messages`;
      requestBody = {
        model: cleanModel,
        system: "You are a professional social media marketing assistant for Xiaohongshu.",
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: imgData.mimeType,
                  data: imgData.data
                }
              },
              {
                type: 'text',
                text: prompt
              }
            ]
          }
        ],
        max_tokens: 4096,
        temperature: 0.7
      };
    } else {
      apiEndpoint = `${formattedBase}/chat/completions`;
      requestBody = {
        model: cleanModel,
        messages: [
          { role: 'system', content: 'You are a professional social media marketing assistant for Xiaohongshu.' },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: prompt
              },
              {
                type: 'image_url',
                image_url: {
                  url: `data:${imgData.mimeType};base64,${imgData.data}`
                }
              }
            ]
          }
        ],
        temperature: 0.7
      };
    }

    console.log(`[AI-GEN] API generating content. Model: "${cleanModel}" (Protocol: ${isAnthropicStyle ? 'Anthropic Messages' : 'OpenAI Completions'}) via ${apiEndpoint}...`);
    try {
      const apiResponse = await fetch(apiEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${openCodeApiKey}`,
          ...(isAnthropicStyle ? {
            'x-api-key': openCodeApiKey,
            'anthropic-version': '2023-06-01'
          } : {})
        },
        body: JSON.stringify(requestBody)
      });

      if (!apiResponse.ok) {
        const errText = await apiResponse.text();
        const apiErrorMsg = `[AI-GEN ERROR] OpenCode API 返回了非 200 状态码 (${apiResponse.status})。`;
        
        console.error("======================================== [AI-GEN API ERROR] ========================================");
        console.error(apiErrorMsg);
        console.error(`请求地址: ${apiEndpoint}`);
        console.error(`请求模型: ${cleanModel}`);
        console.error(`API Key 长度: ${openCodeApiKey ? openCodeApiKey.length : 0} (首尾字符: ${openCodeApiKey ? openCodeApiKey.slice(0, 4) + '...' + openCodeApiKey.slice(-4) : '无'})`);
        console.error(`原始错误正文:\n${errText}`);
        console.error("====================================================================================================");
        
        return res.status(apiResponse.status).json({ 
          error: `大模型接口请求失败 (状态码 ${apiResponse.status})。\n\n大模型返回的原始错误信息：\n${errText}`
        });
      } else {
        const rawText = await apiResponse.text();
        console.log("======================================== [AI-GEN API RESPONSE] ========================================");
        console.log(`[AI-GEN] 状态码: 200 OK`);
        console.log(`[AI-GEN] 收到原始响应内容 (长度 ${rawText.length}):\n${rawText}`);
        console.log("=======================================================================================================");

        try {
          const data = JSON.parse(rawText);
          
          // Robust parser helper to extract only conversational/text content while ignoring thinking/reasoning blocks
          let content = '';
          if (data.content && Array.isArray(data.content)) {
            const textParts = data.content
              .filter((part: any) => part && (part.type === 'text' || part.text))
              .map((part: any) => part.text || '');
            content = textParts.join('\n').trim();
          }

          if (!content && data.choices && Array.isArray(data.choices) && data.choices.length > 0) {
            const choice = data.choices[0];
            if (choice) {
              if (choice.message) {
                if (typeof choice.message.content === 'string') {
                  content = choice.message.content.trim();
                } else if (Array.isArray(choice.message.content)) {
                  const textParts = choice.message.content
                    .filter((part: any) => part && (part.type === 'text' || part.text))
                    .map((part: any) => part.text || '');
                  content = textParts.join('\n').trim();
                }
              } else if (typeof choice.text === 'string') {
                content = choice.text.trim();
              }
            }
          }

          // Ultimate deep search fallback if content is still empty
          if (!content) {
            const foundTexts: string[] = [];
            const deepSearch = (obj: any) => {
              if (!obj || typeof obj !== 'object') return;
              if (obj.type === 'text' && typeof obj.text === 'string') {
                foundTexts.push(obj.text);
                return;
              }
              for (const key of Object.keys(obj)) {
                const val = obj[key];
                if (key === 'content' && typeof val === 'string') {
                  foundTexts.push(val);
                } else if (key === 'text' && typeof val === 'string') {
                  foundTexts.push(val);
                } else if (typeof val === 'object') {
                  deepSearch(val);
                }
              }
            };
            deepSearch(data);
            if (foundTexts.length > 0) {
              content = foundTexts.join('\n').trim();
            }
          }

          if (!content) {
            console.error("======================================== [AI-GEN VALIDATION ERROR] ==================================");
            console.error(`[AI-GEN] 解析失败：从返回的JSON中无法抽离出对话文本。`);
            console.error(`[AI-GEN] 原始结构为:\n`, JSON.stringify(data, null, 2));
            console.error("=====================================================================================================");
            throw new Error(`LLM 接口解析成功，但未能提取到 choices[0].message.content 或 content[0].text 文本回复。请检查您的模型 '${cleanModel}' 返回结构。`);
          }

          console.log("======================================== [AI-GEN EXTRACTED CONTENT] ===================================");
          console.log(`[AI-GEN] 提取到的对话回复正文：\n${content}`);
          console.log("=======================================================================================================");

          const parsed = extractJSON(content);
          if (parsed.xhsTitle && parsed.xhsTitle.length > 20) {
            parsed.xhsTitle = parsed.xhsTitle.substring(0, 20);
          }
          return res.json({ success: true, ...parsed });
        } catch (jsonErr: any) {
          console.error("======================================== [AI-GEN JSON PARSE EXCEPTION] ==============================");
          console.error(`[AI-GEN] 处理大模型文本时发生错误:`, jsonErr.message);
          console.error(`[AI-GEN] 无法结构化以下回答：\n${rawText}`);
          console.error("=====================================================================================================");
          
          return res.status(500).json({ 
            error: `大模型处理失败：${jsonErr.message}。\n\n大模型返回的原始数据：\n${rawText}` 
          });
        }
      }
    } catch (err: any) {
      console.error("======================================== [AI-GEN NETWORK EXCEPTION] ==============================");
      console.error(`[AI-GEN] fetch 连接大模型服务异常:`, err);
      console.error("===================================================================================================");
      
      return res.status(500).json({ 
        error: `连接大模型服务发生网络异常（${err.message || '网络连接超时'}）。` 
      });
    }
  });

  function getXhsCoverImageBase64(xhsCoverImage: string): { data: string; mimeType: string } | null {
    if (!xhsCoverImage) return null;
    
    // Strip query parameters like timestamp `?t=...`
    const cleanUrl = xhsCoverImage.split('?')[0];
    
    if (cleanUrl.startsWith('data:image/')) {
      const matches = cleanUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (matches && matches.length === 3) {
        return { mimeType: matches[1], data: matches[2] };
      }
      return null;
    }

    // Handle local path
    let relativePath = cleanUrl;
    if (relativePath.startsWith('/')) {
      relativePath = relativePath.substring(1);
    }

    let fullPath = '';
    if (relativePath.startsWith('uploads/')) {
      fullPath = path.join(__dirname, relativePath);
    } else if (relativePath.startsWith('downloads/')) {
      // The router maps "/downloads" to physical "__dirname/download" (singular)
      fullPath = path.join(__dirname, 'download', relativePath.substring('downloads/'.length));
    } else if (relativePath.startsWith('download/')) {
      fullPath = path.join(__dirname, relativePath);
    } else {
      const tryUploadPath = path.join(__dirname, 'uploads', relativePath);
      if (fs.existsSync(tryUploadPath)) {
        fullPath = tryUploadPath;
      } else {
        const tryDownloadPath = path.join(__dirname, 'download', relativePath);
        if (fs.existsSync(tryDownloadPath)) {
          fullPath = tryDownloadPath;
        } else {
          fullPath = path.join(__dirname, relativePath);
        }
      }
    }

    console.log(`[AI-GEN] Reading cover image from path: "${fullPath}"`);

    if (fs.existsSync(fullPath)) {
      try {
        const ext = path.extname(fullPath).toLowerCase().replace('.', '');
        let mimeType = 'image/jpeg';
        if (ext === 'png') mimeType = 'image/png';
        else if (ext === 'webp') mimeType = 'image/webp';
        else if (ext === 'gif') mimeType = 'image/gif';

        const fileBuffer = fs.readFileSync(fullPath);
        return {
          mimeType,
          data: fileBuffer.toString('base64'),
        };
      } catch (e) {
        console.error('[AI-GEN] Error reading local cover image:', e);
        return null;
      }
    }

    return null;
  }

  // Delete a downloaded video
  app.delete('/api/videos/*', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const vidPath = req.params[0]; // Gets the full path after /api/videos/
    
    if (!vidPath) return res.status(400).json({ error: 'Video path required' });

    // Clean up DB
    try {
      db.prepare('DELETE FROM assets WHERE file_path = ? AND type = ?').run(vidPath.replace(/\\/g, '/'), 'video');
    } catch(e) {}

    // Ensure users only delete their own
    if (user.role !== 'admin') {
        const pathParts = vidPath.split('/');
        if (pathParts[0] !== user.id.toString()) {
            return res.status(403).json({ error: 'Forbidden' });
        }
    }

    const filePath = path.join(videoDownloadDir, vidPath);
    const thumbPath = path.join(videoThumbDir, vidPath.replace(/\.[^/.]+$/, ".jpg"));

    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
        
        // Cleanup history - search all potential history locations
        const filename = path.basename(vidPath);
        const allHistoryDirs = [videoHistoryDir];
        try {
            const subs = fs.readdirSync(videoHistoryDir).filter(f => fs.statSync(path.join(videoHistoryDir,f)).isDirectory());
            subs.forEach(s => allHistoryDirs.push(path.join(videoHistoryDir, s)));
        } catch(e) {}

        for (const hDir of allHistoryDirs) {
            if (fs.existsSync(hDir)) {
              const historyFiles = fs.readdirSync(hDir).filter(f => f.endsWith('.json'));
              for (const file of historyFiles) {
                try {
                  const jobPath = path.join(hDir, file);
                  const taskData = JSON.parse(fs.readFileSync(jobPath, 'utf-8'));
                  if (taskData.outputVideo === filename) {
                    fs.unlinkSync(jobPath);
                  }
                } catch (e) {}
              }
            }
        }
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: 'Failed to delete video' });
      }
    } else {
      res.status(404).json({ error: 'Video not found' });
    }
  });

  // Delete a video job record
  app.delete('/api/video/jobs/:id', (req, res) => {
    const id = req.params.id;
    
    try {
      // 1. Get task data from DB first to get userId and handle files
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as any;
      
      let taskData: any = null;
      let userId: string | null = null;
      
      if (task) {
        try { taskData = JSON.parse(task.data); } catch(e) {}
        userId = String(task.user_id);
      }

      // 2. Database deletion (Pre-emptive)
      db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      db.prepare('DELETE FROM assets WHERE job_id = ?').run(id);

      // 3. File searches and deletion
      const filename = id.endsWith('.json') ? id : `${id}.json`;
      const searchPaths = [
        path.join(videoTaskDir, filename),
        path.join(videoHistoryDir, filename)
      ];

      if (userId) {
        searchPaths.push(path.join(videoTaskDir, userId, filename));
        searchPaths.push(path.join(videoHistoryDir, userId, filename));
      }

      for (const p of searchPaths) {
        if (fs.existsSync(p)) {
          if (!taskData) {
            try { taskData = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch(e) {}
          }
          try { fs.unlinkSync(p); } catch(e) {}
        }
      }

      // 4. Delete associated media files
      const possibleOutputs = [];
      if (taskData?.outputVideo) possibleOutputs.push(taskData.outputVideo);
      
      for (const output of possibleOutputs) {
        const videoPath = path.join(videoDownloadDir, output);
        const thumbPath = path.join(videoThumbDir, output.replace(/\.[^/.]+$/, ".jpg"));
        if (fs.existsSync(videoPath)) try { fs.unlinkSync(videoPath); } catch(e) {}
        if (fs.existsSync(thumbPath)) try { fs.unlinkSync(thumbPath); } catch(e) {}
      }

      res.json({ success: true });
    } catch (err) {
      console.error('[VideoDelete] Error:', err);
      res.status(500).json({ error: 'Failed to delete job' });
    }
  });

  // Delete a downloaded image
  app.delete('/api/images/*', requireAuth, checkAccess, (req: any, res) => {
    const user = req.session.user;
    const imgPath = req.params[0]; // Gets the full path after /api/images/
    
    if (!imgPath) return res.status(400).json({ error: 'Image path required' });

    // Clean up DB
    try {
      db.prepare('DELETE FROM assets WHERE file_path = ? AND type = ?').run(imgPath.replace(/\\/g, '/'), 'image');
    } catch(e) {}

    // Ensure users only delete their own
    if (user.role !== 'admin') {
        const pathParts = imgPath.split('/');
        // Uploads have "uploads/userid/..." structure, normal has "userid/..."
        const targetUserId = pathParts[0] === 'uploads' ? pathParts[1] : pathParts[0];
        if (targetUserId !== user.id.toString()) {
            return res.status(403).json({ error: 'Forbidden' });
        }
    }

    const isUpload = imgPath.startsWith('uploads/');
    const baseDir = isUpload ? path.join(__dirname, 'uploads') : downloadDir;
    // For uploads we strip the "uploads/" prefix to find the physical file
    const physicalPath = isUpload ? imgPath.replace(/^uploads\//, '') : imgPath;
    
    const filePath = path.join(baseDir, physicalPath);

    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: 'Failed to delete image' });
      }
    } else {
      res.status(404).json({ error: 'Image not found' });
    }
  });

  // Upload images to gallery
  app.post('/api/images/upload', requireAuth, checkAccess, express.json({ limit: '500mb' }), (req: any, res) => {
    const userStoragePath = getUserStoragePath(req, downloadDir);
    const { images, groupId } = req.body;
    if (!images || !Array.isArray(images)) return res.status(400).json({ error: 'Invalid images' });
    
    if (!fs.existsSync(userStoragePath)) fs.mkdirSync(userStoragePath, { recursive: true });
    
    const parsedGroupId = (groupId !== undefined && groupId !== null) ? parseInt(groupId, 10) : null;
    const targetGroupId = isNaN(parsedGroupId as number) ? null : parsedGroupId;
    
    const savedFiles: string[] = [];
    images.forEach((base64: string) => {
      try {
        const matches = base64.match(/^data:image\/([a-zA-Z+]+);base64,(.+)$/);
        if (!matches) return;
        
        const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
        const data = matches[2];
        const buffer = Buffer.from(data, 'base64');
        const filename = `upload_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`;
        fs.writeFileSync(path.join(userStoragePath, filename), buffer);
        
        try {
            const userId = req.session.user.id;
            const relativePath = path.join(userId.toString(), filename).replace(/\\/g, '/');
            db.prepare('INSERT OR IGNORE INTO assets (user_id, type, file_path, group_id) VALUES (?, ?, ?, ?)').run(userId, 'image', relativePath, targetGroupId);
        } catch(e) {}
        
        savedFiles.push(filename);
      } catch (e) {
        console.error('Failed to save uploaded image:', e);
      }
    });
    
    res.json({ success: true, files: savedFiles });
  });

  // Update gallery image
  app.post('/api/gallery/update', requireAuth, checkAccess, express.json({ limit: '500mb' }), (req: any, res) => {
    const userStoragePath = getUserStoragePath(req, downloadDir);
    const { filename, image } = req.body;
    if (!filename || !image) return res.status(400).json({ error: 'Missing filename or image' });
    
    try {
      const matches = image.match(/^data:image\/([a-zA-Z+]+);base64,(.+)$/);
      if (!matches) return res.status(400).json({ error: 'Invalid image format' });
      
      const data = matches[2];
      const buffer = Buffer.from(data, 'base64');
      const filePath = path.join(userStoragePath, filename);
      
      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'Original image not found' });
      }
      
      fs.writeFileSync(filePath, buffer);
      
      // Also delete thumbnail so it gets regenerated
      const thumbPath = path.join(thumbDownloadsDir, filename);
      if (fs.existsSync(thumbPath)) {
        fs.unlinkSync(thumbPath);
      }
      
      res.json({ success: true });
    } catch (e) {
      console.error('Failed to update gallery image:', e);
      res.status(500).json({ error: 'Failed to update image' });
    }
  });

  // Copy gallery images to uploads for task reference
  app.post('/api/images/copy-to-uploads', requireAuth, (req: any, res) => {
    const { filenames } = req.body;
    const user = req.session.user;
    if (!filenames || !Array.isArray(filenames)) return res.status(400).json({ error: 'Invalid filenames' });
    
    const copiedUrls: string[] = [];
    filenames.forEach((filename: string) => {
      let sourcePath = '';
      let baseDir = '';
      if (filename.startsWith('uploads/')) {
        baseDir = uploadsDir;
        sourcePath = path.join(uploadsDir, filename.replace(/^uploads\//, ''));
      } else {
        baseDir = downloadDir;
        sourcePath = path.join(downloadDir, filename);
      }
      
      if (!fs.existsSync(sourcePath)) {
        const fallbackSourcePath = path.join(baseDir, path.basename(filename));
        if (fs.existsSync(fallbackSourcePath)) {
          sourcePath = fallbackSourcePath;
        }
      }
      
      const baseName = path.basename(filename); // Extract just the file name (no directories)
      const destFilename = `ref_gallery_${Date.now()}_${Math.floor(Math.random() * 1000)}_${baseName}`;
      
      // Save it properly in the user's upload subdirectory
      const userUploadsDir = path.join(uploadsDir, user.id.toString());
      if (!fs.existsSync(userUploadsDir)) {
          fs.mkdirSync(userUploadsDir, { recursive: true });
      }
      
      const destPath = path.join(userUploadsDir, destFilename);
      
      if (fs.existsSync(sourcePath)) {
        try {
          fs.copyFileSync(sourcePath, destPath);
          const relativeDest = path.join(user.id.toString(), destFilename).replace(/\\/g, '/');
          copiedUrls.push(`/uploads/${relativeDest}`);
        } catch (e) {
          console.error('Failed to copy image to uploads:', e);
        }
      }
    });
    
    res.json({ success: true, urls: copiedUrls });
  });

  // Find realesrgan-ncnn-vulkan executable command
  function getRealESRGANCommand(): string {
    let customPath = '';
    try {
      const configRow = db.prepare('SELECT value FROM system_config WHERE key = ?').get('app_config') as any;
      if (configRow && configRow.value) {
        const config = JSON.parse(configRow.value);
        if (config.realesrganPath && config.realesrganPath.trim()) {
          customPath = config.realesrganPath.trim();
        }
      }
    } catch (e) {}

    if (customPath) {
      if (fs.existsSync(customPath)) {
        return `"${customPath}"`;
      }
      const absCustom = path.resolve(process.cwd(), customPath);
      if (fs.existsSync(absCustom)) {
        return `"${absCustom}"`;
      }
      return customPath.includes(' ') ? `"${customPath}"` : customPath;
    }

    const isWin = process.platform === 'win32';
    const binName = isWin ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';
    
    const possiblePaths = [
      path.join(process.cwd(), binName),
      path.join(process.cwd(), 'bin', binName),
      path.join(process.cwd(), 'tools', binName),
      path.join(process.cwd(), 'realesrgan', binName),
      path.join(process.cwd(), 'realesrgan-ncnn-vulkan', binName),
    ];
    
    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        return `"${p}"`;
      }
    }
    return binName;
  }

  // Helper function to apply high-fidelity micro film grain
  async function applyFilmGrain(inputPath: string, outputPath: string, strength: number = 0.015) {
    try {
      const img = sharp(inputPath);
      const { width, height } = await img.metadata();
      if (!width || !height) return;

      console.log(`🎬 [Film Grain] Generating high-fidelity grain (${width}x${height}, strength: ${(strength * 100).toFixed(1)}%)`);

      // Allocate single-channel grayscale raw buffer for the noise map
      const pixelCount = width * height;
      const noiseBuffer = Buffer.alloc(pixelCount);
      
      // In soft-light blend, 128 is perfectly neutral (0% change).
      // The contrast/amplitude of the noise determines the grain's visibility.
      // For strength = 0.015, maxOffset = 0.015 * 128 * 10 = 19 (deviation from 128)
      const maxOffset = Math.max(5, Math.min(120, Math.round(strength * 128 * 10)));

      for (let i = 0; i < pixelCount; i++) {
        // Fast uniform random noise centered at 128
        const offset = Math.floor((Math.random() - 0.5) * 2 * maxOffset);
        noiseBuffer[i] = 128 + offset;
      }

      // Convert raw noise buffer to a sharp image
      const noiseImg = await sharp(noiseBuffer, {
        raw: {
          width,
          height,
          channels: 1
        }
      })
      .png()
      .toBuffer();

      // Composite the noise over the original image using soft-light blending
      const tempPath = `${outputPath}.grain.tmp`;
      await img
        .composite([{
          input: noiseImg,
          blend: 'soft-light'
        }])
        .toFile(tempPath);

      if (fs.existsSync(tempPath)) {
        fs.renameSync(tempPath, outputPath);
        console.log(`✅ [Film Grain] Successfully applied film grain to upscaled image: ${outputPath}`);
      }
    } catch (err: any) {
      console.error('❌ [Film Grain] Failed to apply film grain:', err);
    }
  }

  // Super-resolution (Upscale 2x) endpoint
  app.post('/api/images/upscale', requireAuth, checkAccess, async (req: any, res) => {
    const { assetId } = req.body;
    const user = req.session.user;
    
    if (!assetId) {
      return res.status(400).json({ error: '请提供图片ID (assetId is required)' });
    }
    
    try {
      // 1. Fetch asset from DB
      const row = db.prepare('SELECT * FROM assets WHERE id = ?').get(assetId) as any;
      if (!row) {
        return res.status(404).json({ error: '未找到该图片资源' });
      }
      
      // Permission check: admins can access any asset, regular users only their own
      if (user.role !== 'admin' && row.user_id !== user.id) {
        return res.status(403).json({ error: '您无权操作此图片资源' });
      }
      
      const relativeInputPath = row.file_path;
      // In the gallery, asset type is 'image', which resides relative to downloadDir
      const absoluteInputPath = path.join(downloadDir, relativeInputPath);
      
      if (!fs.existsSync(absoluteInputPath)) {
        return res.status(404).json({ error: '物理文件不存在' });
      }
      
      // 2. Validate current resolution (must not be 4K)
      let meta;
      try {
        meta = await sharp(absoluteInputPath).metadata();
      } catch (e: any) {
        return res.status(500).json({ error: `无法读取图片元数据: ${e.message}` });
      }
      
      if (meta.width && meta.height) {
        const maxDim = Math.max(meta.width, meta.height);
        const minDim = Math.min(meta.width, meta.height);
        if (maxDim >= 3200 || minDim >= 2160) {
          return res.status(400).json({ error: '该图片已是4K超高清分辨率，无需继续超分' });
        }
      }
      
      // 3. Define output filename & paths
      const ext = path.extname(relativeInputPath);
      const baseName = path.basename(relativeInputPath, ext);
      const dirName = path.dirname(relativeInputPath);
      
      // Output file path with suffix '_2x_timestamp'
      const outputFilename = `${baseName}_2x_${Date.now()}${ext}`;
      const relativeOutputPath = path.join(dirName, outputFilename).replace(/\\/g, '/');
      const absoluteOutputPath = path.join(downloadDir, relativeOutputPath);
      
      // Ensure directory exists
      fs.mkdirSync(path.dirname(absoluteOutputPath), { recursive: true });
      
      const cmdBin = getRealESRGANCommand();
      // s = 2 for 2x upscaling
      const cmd = `${cmdBin} -i "${absoluteInputPath}" -o "${absoluteOutputPath}" -s 2`;
      
      console.log(`🚀 [Super-Resolution] Attempting GPU-accelerated upscale: ${cmd}`);
      
      exec(cmd, (err, stdout, stderr) => {
        if (err) {
          console.warn(`⚠️ [Super-Resolution] GPU upscale failed or driver not supported. Error: ${err.message}. Stderr: ${stderr}`);
          console.log(`🔄 [Super-Resolution] Falling back to CPU mode (-g -1)...`);
          
          const cpuCmd = `${cmdBin} -i "${absoluteInputPath}" -o "${absoluteOutputPath}" -s 2 -g -1`;
          console.log(`🚀 [Super-Resolution] Running CPU upscale: ${cpuCmd}`);
          
          exec(cpuCmd, (cpuErr, cpuStdout, cpuStderr) => {
            if (cpuErr) {
              console.error(`❌ [Super-Resolution] CPU fallback upscale also failed! Error: ${cpuErr.message}. Stderr: ${cpuStderr}`);
              
              const isWin = process.platform === 'win32';
              const errorInstructions = isWin 
                ? '【未找到或无法执行 Real-ESRGAN 程序】\n\n请按照以下步骤解决：\n' +
                  '1. 访问官方发布页下载 Windows 版本：\n   https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.1.0\n' +
                  '   (请选择 "realesrgan-ncnn-vulkan-20220424-windows.zip")\n' +
                  '2. 解压下载的压缩包，将解压后的文件夹（包含 realesrgan-ncnn-vulkan.exe 与 models 文件夹）复制到本项目根目录下。\n' +
                  '3. 或者，在系统后台的“系统参数设置”中，在“Real-ESRGAN 超分执行文件路径”中，填写解压出来的 .exe 文件的【绝对路径】(例如: F:\\tools\\realesrgan-ncnn-vulkan.exe)。'
                : '【未找到或无法执行 Real-ESRGAN 程序】\n\n请确保您的系统安装了 realesrgan-ncnn-vulkan，并在系统设置中配置了正确的命令或绝对路径。';
              
              return res.status(500).json({ 
                error: `超分环境未就绪！\n\n${errorInstructions}\n\n系统错误详情: ${cpuErr.message}` 
              });
            }
            
            completeUpscale(relativeOutputPath, absoluteOutputPath, row.group_id);
          });
        } else {
          completeUpscale(relativeOutputPath, absoluteOutputPath, row.group_id);
        }
      });
      
      async function completeUpscale(relOut: string, absOut: string, groupId: number | null) {
        if (!fs.existsSync(absOut)) {
          return res.status(500).json({ error: '超分成功结束，但未生成输出文件' });
        }
        
        try {
          // Apply 1.5% cinematic film grain to neutralize AI watercolor/plastic texture and make details look 100% natural!
          await applyFilmGrain(absOut, absOut, 0.015);

          // 4. Register new upscaled asset in the database
          const stmt = db.prepare('INSERT INTO assets (user_id, type, file_path, group_id) VALUES (?, ?, ?, ?)');
          const info = stmt.run(user.id, 'image', relOut, groupId);
          const newAssetId = info.lastInsertRowid;
          
          console.log(`✅ [Super-Resolution] Successfully upscaled image. New Asset ID: ${newAssetId}`);
          
          res.json({
            success: true,
            message: '超分成功！',
            asset: {
              id: newAssetId,
              path: relOut,
              userId: user.id,
              username: user.username,
              createdAt: new Date().toISOString(),
              groupId: groupId,
              resolutionTag: '2K'
            }
          });
        } catch (dbErr: any) {
          console.error('❌ [Super-Resolution] Failed to insert upscaled asset into database:', dbErr);
          res.status(500).json({ error: `超分完成，但保存到数据库失败: ${dbErr.message}` });
        }
      }
      
    } catch (err: any) {
      console.error('❌ [Super-Resolution] Unexpected error:', err);
      res.status(500).json({ error: `超分处理发生意外错误: ${err.message}` });
    }
  });

  app.post("/api/gallery/save-manual-edit", async (req, res) => {
    const { filename, base64 } = req.body;
    if (!filename || !base64) {
      return res.status(400).json({ error: "Filename and base64 string are required" });
    }

    const filePath = path.join(downloadDir, filename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: "File not found" });
    }

    try {
      console.log(`🖌️ [Manual Edit] Saving edited image: ${filename}`);
      // Remove data:image/...;base64, prefix
      const base64Data = base64.replace(/^data:image\/\w+;base64,/, "");
      const buffer = Buffer.from(base64Data, 'base64');
      
      fs.writeFileSync(filePath, buffer);
      
      // Delete thumbnail so it gets regenerated
      const thumbPath = path.join(thumbDownloadsDir, filename);
      if (fs.existsSync(thumbPath)) {
        fs.unlinkSync(thumbPath);
      }
      
      res.json({ status: "ok", message: "Image saved successfully" });
    } catch (error) {
      console.error(`❌ [Manual Edit] Failed: ${filename}`, error);
      res.status(500).json({ error: "Failed to save edited image" });
    }
  });

  // API to trigger one-click watermark removal
  app.post("/api/gallery/auto-watermark", async (req, res) => {
    const { filename, imageQuality } = req.body;
    if (!filename) return res.status(400).json({ error: "Filename is required" });

    const filePath = path.join(downloadDir, filename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: "File not found" });
    }

    try {
      console.log(`✨ [One-Click Watermark] Processing: ${filename} (Mode: ${imageQuality || 'performance'})...`);
      const { autoInpaint } = await import("./watermarkRemover.js");
      
      const success = await autoInpaint(filePath, imageQuality || 'performance');
      
      if (success) {
        // Delete thumbnail so it gets regenerated
        const thumbPath = path.join(thumbDownloadsDir, filename);
        if (fs.existsSync(thumbPath)) {
          fs.unlinkSync(thumbPath);
        }
        res.json({ status: "ok", message: "Watermark removed successfully" });
      } else {
        res.json({ status: "ignored", message: "No watermark detected or processing skipped" });
      }
    } catch (error) {
      console.error(`❌ [One-Click Watermark] Failed: ${filename}`, error);
      res.status(500).json({ error: "Failed to process image" });
    }
  });

  // Register/Update Local Server node (preserve pool settings & stats across restarts!)
  try {
    db.prepare("DELETE FROM workers WHERE id IS NULL OR (token = 'local-server' AND id != 'local-server-id')").run();
    const existingLocal = db.prepare("SELECT id, name FROM workers WHERE id = 'local-server-id'").get() as { id: string; name: string } | undefined;
    if (!existingLocal) {
      db.prepare(`
        INSERT INTO workers (
          id, name, token, status, capabilities, ip_address,
          worker_mode, pool_group, pool_state, is_disabled, flow_concurrency, low_credit_threshold
        ) VALUES (?, ?, ?, 'idle', ?, '127.0.0.1', 'pool', 'default', 'online', 0, 2, 20)
      `).run('local-server-id', '本机服务器', 'local-server', JSON.stringify(['gemini_image', 'gemini_video', 'flow_video']));
    } else {
      const upgradedName = existingLocal.name === 'Local Server (Built-in)' ? '本机服务器' : existingLocal.name;
      db.prepare(`
        UPDATE workers
        SET name = ?, status = 'idle', active_slots = 0, capabilities = ?, last_seen = CURRENT_TIMESTAMP,
            worker_mode = COALESCE(NULLIF(worker_mode, ''), 'pool'),
            pool_group = COALESCE(NULLIF(pool_group, ''), 'default')
        WHERE id = 'local-server-id'
      `).run(upgradedName, JSON.stringify(['gemini_image', 'gemini_video', 'flow_video']));
    }
    console.log('[Worker] Local Server node ready in unified pool.');

    // 2. Reset stale local running tasks (tasks with running status but no worker_id)
    // This handles tasks that were interrupted by a server restart
    const resetCount = db.prepare("UPDATE tasks SET status = 'pending', progress = 0 WHERE status = 'running' AND (worker_id IS NULL OR worker_id = 'local-server-id')").run();
    if (resetCount.changes > 0) {
        console.log(`[Startup] Reset ${resetCount.changes} stale local running tasks to pending.`);
    }
  } catch(e) {
    console.error('Failed to initialize local server node or reset tasks:', e);
  }

  // Start the automation watcher
  startAutomationWatcher();
  
  // Start the Xiaohongshu automation watcher
  startXhsAutomationWatcher();

  // Start the video automation watcher
  const getVideoConcurrency = () => {
    return 1; // Strictly enforce sequential execution (one-by-one)
  };
  startVideoAutomationWatcher(getVideoConcurrency);

  // Start the AI video (Google Flow) automation watcher
  startAiVideoAutomationWatcher();

  // Start Proxy Service
  proxyService.start();

  // Expose worker_dist for remote updates
  app.use('/worker-files', express.static(path.join(__dirname, 'worker_dist')));

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const httpServer = createServer(app);
  dispatcherService.attach(httpServer);

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
