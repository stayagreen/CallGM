import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Server
} from 'lucide-react';

interface LocalPoolStatus {
  ok: boolean;
  machineId: string;
  hostname: string;
  connected: boolean;
  serverUrl: string;
  workerId: string | null;
  workerName: string | null;
  poolGroup: string;
  flowConcurrency: number;
  enrollmentState: 'idle' | 'pending' | 'approved' | 'rejected';
  enrollmentId: string | null;
  enrollmentMessage: string;
  browserConnected: boolean;
  workspaceReady: boolean;
  needsAuth: boolean;
  authReason: string;
  googleEmail: string | null;
  credits: number | null;
  currentUrl: string;
}

const HANDSHAKE_BASE = 'http://127.0.0.1:41234';

export function PoolEnrollPage() {
  const serverOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const installCmd = `irm ${serverOrigin}/pool_install.ps1 | iex`;

  const [localStatus, setLocalStatus] = useState<LocalPoolStatus | null>(null);
  const [clientReachable, setClientReachable] = useState<'checking' | 'online' | 'offline'>('checking');
  const [nodeName, setNodeName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [openingFlow, setOpeningFlow] = useState(false);
  const [flowFeedback, setFlowFeedback] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [copiedCmd, setCopiedCmd] = useState(false);

  const pollLocalStatus = useCallback(async () => {
    try {
      const res = await fetch(`${HANDSHAKE_BASE}/pool-status`, {
        method: 'GET',
        cache: 'no-store'
      });
      if (!res.ok) throw new Error('local worker error');
      const data = (await res.json()) as LocalPoolStatus;
      setLocalStatus(data);
      setClientReachable('online');
      if (!nameTouched) {
        const defaultName = data.googleEmail
          ? `${data.hostname || 'VM'}-${data.googleEmail.split('@')[0]}`
          : (data.hostname || 'VM-Node');
        setNodeName(defaultName.slice(0, 48));
      }
    } catch {
      setClientReachable('offline');
    }
  }, [nameTouched]);

  useEffect(() => {
    void pollLocalStatus();
    const timer = setInterval(() => void pollLocalStatus(), 2500);
    return () => clearInterval(timer);
  }, [pollLocalStatus]);

  const handleOpenFlow = async () => {
    setOpeningFlow(true);
    setFlowFeedback(null);
    setActionError('');
    try {
      const res = await fetch(`${HANDSHAKE_BASE}/open-flow`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setFlowFeedback({
          type: 'error',
          text: data.error || '拉起 Flow 浏览器失败，请确认本机已安装 Google Chrome'
        });
      } else {
        setFlowFeedback({
          type: 'ok',
          text: '已拉起 / 切换至 9223 专用 Google Flow 浏览器窗口，请在该窗口中登录 Google 账号。'
        });
        setTimeout(() => void pollLocalStatus(), 1500);
      }
    } catch {
      setFlowFeedback({
        type: 'error',
        text: '无法联系本机号池客户端，请先运行一键部署命令'
      });
    } finally {
      setOpeningFlow(false);
    }
  };

  const handleEnroll = async () => {
    setSubmitting(true);
    setActionError('');
    try {
      const res = await fetch(`${HANDSHAKE_BASE}/enroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverUrl: serverOrigin,
          nodeName: nodeName.trim() || localStatus?.hostname || 'VM-Node'
        })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setActionError(data.error || '提交入池申请失败，请稍后重试');
      } else {
        await pollLocalStatus();
      }
    } catch {
      setActionError('无法连接本机客户端，请确认命令行黑框仍在运行');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReset = async () => {
    if (!window.confirm('确定重置本机节点身份吗？（适合克隆虚拟机后重新绑定为新节点）')) return;
    setActionError('');
    try {
      await fetch(`${HANDSHAKE_BASE}/reset-enrollment`, { method: 'POST' });
      setNameTouched(false);
      await pollLocalStatus();
    } catch {
      setActionError('重置失败');
    }
  };

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(installCmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {}
  };

  const isJoined = Boolean(localStatus?.connected && localStatus?.workerId);
  const isPending = !isJoined && localStatus?.enrollmentState === 'pending';
  const isRejected = !isJoined && localStatus?.enrollmentState === 'rejected';
  const googleReady = Boolean(localStatus?.browserConnected && !localStatus?.needsAuth && (localStatus?.workspaceReady || localStatus?.googleEmail));

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex items-center justify-center p-4 sm:p-6">
      <div className="w-full max-w-xl bg-white border border-slate-200 rounded-xl overflow-hidden">
        {/* Header */}
        <div className="px-6 py-5 border-b border-slate-200 flex items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-bold text-slate-900">AI 视频账号池 · 电脑一键接入向导</h1>
            <p className="text-xs text-slate-500 mt-0.5 font-mono truncate">
              主服务器：{serverOrigin}
            </p>
          </div>
          <a
            href="/"
            className="text-xs font-semibold text-slate-600 hover:text-slate-900 whitespace-nowrap"
          >
            返回工作台
          </a>
        </div>

        <div className="p-6 space-y-5">
          {/* Already Joined Success Banner */}
          {isJoined && localStatus && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-5 space-y-3">
              <div className="flex items-start gap-3">
                <CheckCircle2 size={22} className="text-emerald-600 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-sm font-bold text-emerald-900">
                    已成功加入号池并在线接单
                  </div>
                  <div className="mt-1 text-xs text-emerald-800 space-y-1 tabular-nums">
                    <div>
                      节点名称：<strong>{localStatus.workerName}</strong> · 分组{' '}
                      <strong>{localStatus.poolGroup || 'default'}</strong> · 并发上限{' '}
                      <strong>{localStatus.flowConcurrency}</strong>
                    </div>
                    <div>
                      当前 Flow 账号：
                      <span className="font-mono">
                        {localStatus.googleEmail || '已连接（待下次检测同步）'}
                      </span>
                      {localStatus.credits !== null && (
                        <span> · 剩余积分 {localStatus.credits.toLocaleString()}</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-between pt-2 border-t border-emerald-200/70 text-xs">
                <span className="text-emerald-700">
                  保持本机命令行窗口常开即可无人值守接单，关掉此页面不影响运行。
                </span>
                <button
                  type="button"
                  onClick={() => void handleReset()}
                  className="inline-flex items-center gap-1 text-slate-600 hover:text-red-600 font-semibold shrink-0 ml-3 cursor-pointer"
                >
                  <RotateCcw size={12} />
                  重置节点
                </button>
              </div>
            </div>
          )}

          {/* Step 1: Local Client Connection */}
          <div className="rounded-xl border border-slate-200 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-xs font-bold text-slate-900">1. 本机号池客户端</div>
              {clientReachable === 'online' ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                  <span className="w-2 h-2 rounded-full bg-emerald-600" />
                  已就绪（{localStatus?.hostname}）
                </span>
              ) : clientReachable === 'checking' ? (
                <span className="text-xs text-slate-500">正在检测本机客户端...</span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700">
                  <span className="w-2 h-2 rounded-full bg-amber-500" />
                  未运行
                </span>
              )}
            </div>

            {clientReachable === 'offline' && (
              <div className="space-y-2.5 text-xs text-slate-600">
                <p>
                  请在这台电脑（本地电脑 / 虚拟机 / 云服务器均可）上打开 <strong>PowerShell</strong>，粘贴运行以下一键部署命令（自动安装 Node、Chrome 与客户端）：
                </p>
                <div className="flex items-center gap-2 bg-slate-900 text-slate-100 rounded-lg px-3 py-2.5 font-mono text-xs">
                  <code className="flex-1 overflow-x-auto whitespace-nowrap">{installCmd}</code>
                  <button
                    type="button"
                    onClick={() => void copyCommand()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-700 hover:bg-slate-600 text-white rounded text-xs font-sans font-semibold shrink-0 cursor-pointer"
                  >
                    {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
                    {copiedCmd ? '已复制' : '复制'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Step 2: Google Flow Browser & Login */}
          <div className="rounded-xl border border-slate-200 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-xs font-bold text-slate-900">2. Google Flow 账号状态（9223 专用浏览器）</div>
              {clientReachable !== 'online' ? (
                <span className="text-xs text-slate-400">等待第 1 步完成</span>
              ) : googleReady ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                  <span className="w-2 h-2 rounded-full bg-emerald-600" />
                  已登录就绪
                </span>
              ) : localStatus?.needsAuth ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-700">
                  <span className="w-2 h-2 rounded-full bg-red-600" />
                  需要登录 Google
                </span>
              ) : localStatus?.browserConnected ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700">
                  <span className="w-2 h-2 rounded-full bg-amber-500" />
                  请打开 Flow 登录账号
                </span>
              ) : (
                <span className="text-xs text-slate-500">浏览器未启动</span>
              )}
            </div>

            {clientReachable === 'online' && localStatus && (
              <div className="space-y-3 text-xs">
                <div className="grid grid-cols-2 gap-3 bg-slate-50 rounded-lg p-3 border border-slate-100 tabular-nums">
                  <div>
                    <div className="text-slate-500">识别到的 Google 邮箱</div>
                    <div className="mt-0.5 font-mono font-semibold text-slate-900 truncate">
                      {localStatus.googleEmail || '未检测到登录账号'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">当前剩余积分</div>
                    <div className="mt-0.5 font-semibold text-slate-900">
                      {localStatus.credits !== null ? localStatus.credits.toLocaleString() : '进入 Flow 后自动读取'}
                    </div>
                  </div>
                </div>

                {localStatus.needsAuth && localStatus.authReason && (
                  <div className="text-xs text-red-700 flex items-center gap-1.5">
                    <AlertTriangle size={13} className="shrink-0" />
                    <span>{localStatus.authReason}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={openingFlow}
                    onClick={() => void handleOpenFlow()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                  >
                    <ExternalLink size={13} />
                    {openingFlow ? '正在拉起浏览器...' : '打开 / 切到 Flow 登录页'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void pollLocalStatus()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                  >
                    <RefreshCw size={13} />
                    刷新检测
                  </button>
                </div>

                {flowFeedback && (
                  <div
                    className={`rounded-lg px-3 py-2 text-xs flex items-start gap-1.5 ${
                      flowFeedback.type === 'error'
                        ? 'bg-red-50 border border-red-200 text-red-700'
                        : 'bg-emerald-50 border border-emerald-200 text-emerald-700'
                    }`}
                  >
                    {flowFeedback.type === 'error' ? (
                      <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                    ) : (
                      <CheckCircle2 size={13} className="shrink-0 mt-0.5" />
                    )}
                    <span>{flowFeedback.text}</span>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Step 3: One-Click Apply to Join Pool */}
          {!isJoined && (
            <div className="rounded-xl border border-slate-200 p-4 space-y-3">
              <div className="text-xs font-bold text-slate-900">3. 申请加入号池（管理员确认即生效）</div>

              <div>
                <label className="block text-xs text-slate-600 mb-1">节点显示名称（可选）</label>
                <input
                  type="text"
                  value={nodeName}
                  onChange={(e) => {
                    setNameTouched(true);
                    setNodeName(e.target.value);
                  }}
                  placeholder="例如：VM-01"
                  disabled={clientReachable !== 'online' || isPending}
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg outline-none focus:border-slate-500 disabled:bg-slate-50"
                />
              </div>

              {isPending && (
                <div className="rounded-lg border border-blue-200 bg-blue-50/70 px-3.5 py-3 text-xs text-blue-900 flex items-start gap-2.5">
                  <Clock size={16} className="text-blue-600 shrink-0 mt-0.5 animate-spin" />
                  <div>
                    <div className="font-bold">已提交入池申请，等待管理员确认...</div>
                    <div className="text-blue-700 mt-0.5">
                      请在主电脑打开后台 <strong>管理员 → 号池监控</strong>，点击顶部申请条上的「确认入池」按钮。确认后本机将在 3 秒内自动连接上线。
                    </div>
                  </div>
                </div>
              )}

              {isRejected && (
                <div className="rounded-lg border border-red-200 bg-red-50/70 px-3.5 py-2.5 text-xs text-red-800 flex items-center gap-2">
                  <AlertTriangle size={14} className="text-red-600 shrink-0" />
                  <span>上次入池申请已被管理员拒绝，如有需要可重新点击下方按钮申请。</span>
                </div>
              )}

              {actionError && (
                <div className="text-xs text-red-600 flex items-center gap-1.5">
                  <AlertTriangle size={13} className="shrink-0" />
                  <span>{actionError}</span>
                </div>
              )}

              <button
                type="button"
                disabled={clientReachable !== 'online' || submitting || isPending}
                onClick={() => void handleEnroll()}
                className="w-full py-2.5 px-4 rounded-lg text-xs font-bold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                <Server size={14} />
                {isPending
                  ? '等待管理员确认中...'
                  : submitting
                    ? '正在提交申请...'
                    : '申请加入 AI 视频号池'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
