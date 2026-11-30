import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  Copy,
  Edit3,
  ExternalLink,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Terminal,
  Trash2,
  X
} from 'lucide-react';

interface PendingEnrollment {
  id: string;
  machine_id: string;
  hostname: string | null;
  node_name: string;
  ip_address: string | null;
  google_email: string | null;
  credits: number | null;
  status: string;
  pool_group: string;
  flow_concurrency: number;
  updated_at: string;
}

export interface PoolNode {
  id: string;
  name: string;
  token: string;
  ip_address: string | null;
  status: string;
  worker_mode: 'pool' | 'personal';
  pool_group: string;
  pool_state: 'online' | 'busy' | 'recovering' | 'cooling' | 'need_auth' | 'low_credits' | 'disabled' | 'offline';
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
  recovery_count?: number;
  consecutive_transient_fails?: number;
  last_recovery_at?: string | null;
  last_seen: string | null;
  last_probe_at: string | null;
  connected: boolean;
  is_local_server?: boolean;
}

interface PoolSummary {
  onlineNodes: number;
  healthyNodes: number;
  busyNodes: number;
  alertNodes: number;
  totalNodes: number;
  activeSlots: number;
  totalSlots: number;
  freeSlots: number;
  totalCredits: number | null;
  todaySuccess: number;
  todayFail: number;
  poolGroups: string[];
}

interface ScreenshotState {
  node: PoolNode;
  loading: boolean;
  imageBase64?: string;
  url?: string;
  title?: string;
  capturedAt?: number;
  error?: string;
}

const STATE_META: Record<
  PoolNode['pool_state'],
  { label: string; dotClass: string; textClass: string }
> = {
  online: { label: '在线可用', dotClass: 'bg-emerald-600', textClass: 'text-emerald-700' },
  busy: { label: '满载执行中', dotClass: 'bg-blue-600', textClass: 'text-blue-700' },
  recovering: { label: '自愈重启中', dotClass: 'bg-sky-500 animate-pulse', textClass: 'text-sky-700' },
  cooling: { label: '限流冷却中', dotClass: 'bg-amber-600', textClass: 'text-amber-700' },
  need_auth: { label: '需登录/验证', dotClass: 'bg-red-600', textClass: 'text-red-700' },
  low_credits: { label: '积分不足', dotClass: 'bg-amber-600', textClass: 'text-amber-700' },
  disabled: { label: '已暂停接单', dotClass: 'bg-slate-400', textClass: 'text-slate-600' },
  offline: { label: '离线', dotClass: 'bg-slate-300', textClass: 'text-slate-500' }
};

function formatTimeShort(ts?: string | number | null): string {
  if (!ts) return '—';
  const d =
    typeof ts === 'number'
      ? new Date(ts)
      : new Date(ts.endsWith('Z') || ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function buildConfigJson(token: string, poolGroup: string, flowConcurrency: number, workerMode: 'pool' | 'personal') {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://your-server:4000';
  return JSON.stringify(
    {
      SERVER_URL: origin,
      WORKER_TOKEN: token,
      WORKER_MODE: workerMode,
      POOL_GROUP: poolGroup || 'default',
      FLOW_CONCURRENCY: flowConcurrency
    },
    null,
    2
  );
}

export function AiVideoPoolMonitor() {
  const [nodes, setNodes] = useState<PoolNode[]>([]);
  const [summary, setSummary] = useState<PoolSummary | null>(null);
  const [enrollments, setEnrollments] = useState<PendingEnrollment[]>([]);
  const [enrollmentDrafts, setEnrollmentDrafts] = useState<Record<string, { name: string; poolGroup: string; flowConcurrency: number }>>({});
  const [loading, setLoading] = useState(true);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);

  const [modeFilter, setModeFilter] = useState<'pool' | 'personal' | 'all'>('pool');
  const [statusFilter, setStatusFilter] = useState<'all' | 'healthy' | 'alert' | 'offline'>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [probingIds, setProbingIds] = useState<Set<string>>(new Set());
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [screenshot, setScreenshot] = useState<ScreenshotState | null>(null);
  const [probeNotice, setProbeNotice] = useState<{ type: 'success' | 'warning' | 'error'; text: string } | null>(null);

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [deployModalTab, setDeployModalTab] = useState<'auto' | 'manual'>('auto');
  const [createForm, setCreateForm] = useState({
    name: '',
    poolGroup: 'default',
    flowConcurrency: 2,
    lowCreditThreshold: 20,
    googleEmail: '',
    workerMode: 'pool' as 'pool' | 'personal'
  });
  const [createdConfigNode, setCreatedConfigNode] = useState<{
    name: string;
    token: string;
    pool_group: string;
    flow_concurrency: number;
    worker_mode: 'pool' | 'personal';
  } | null>(null);

  const [editingNode, setEditingNode] = useState<PoolNode | null>(null);
  const [editForm, setEditForm] = useState({
    name: '',
    pool_group: 'default',
    flow_concurrency: 2,
    low_credit_threshold: 20,
    google_email: '',
    worker_mode: 'pool' as 'pool' | 'personal'
  });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const fetchPoolData = useCallback(async () => {
    try {
      const [nodesRes, enrollRes] = await Promise.all([
        fetch('/api/admin/pool/nodes'),
        fetch('/api/admin/pool/enrollments')
      ]);
      if (nodesRes.ok) {
        const data = await nodesRes.json();
        if (Array.isArray(data.nodes)) setNodes(data.nodes);
        if (data.summary) setSummary(data.summary);
      }
      if (enrollRes.ok) {
        const list = await enrollRes.json();
        if (Array.isArray(list)) {
          setEnrollments(list);
          setEnrollmentDrafts((prev) => {
            const next = { ...prev };
            for (const item of list) {
              if (!next[item.id]) {
                next[item.id] = {
                  name: item.node_name || item.hostname || 'VM-Node',
                  poolGroup: item.pool_group || 'default',
                  flowConcurrency: item.flow_concurrency || 2
                };
              }
            }
            return next;
          });
        }
      }
      setLastUpdatedAt(Date.now());
    } catch (err) {
      console.error('Failed to load pool monitor:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  const handleApproveEnrollment = async (item: PendingEnrollment) => {
    const draft = enrollmentDrafts[item.id] || {
      name: item.node_name,
      poolGroup: item.pool_group || 'default',
      flowConcurrency: item.flow_concurrency || 2
    };
    setBusyActionId(item.id);
    try {
      const res = await fetch(`/api/admin/pool/enrollments/${encodeURIComponent(item.id)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: draft.name,
          poolGroup: draft.poolGroup,
          flowConcurrency: draft.flowConcurrency
        })
      });
      if (res.ok) {
        await fetchPoolData();
      }
    } finally {
      setBusyActionId(null);
    }
  };

  const handleRejectEnrollment = async (id: string) => {
    setBusyActionId(id);
    try {
      const res = await fetch(`/api/admin/pool/enrollments/${encodeURIComponent(id)}/reject`, {
        method: 'POST'
      });
      if (res.ok) {
        await fetchPoolData();
      }
    } finally {
      setBusyActionId(null);
    }
  };

  useEffect(() => {
    void fetchPoolData();
    const timer = setInterval(() => {
      void fetchPoolData();
    }, 5000);
    return () => clearInterval(timer);
  }, [fetchPoolData]);

  const poolGroups = useMemo(() => {
    const set = new Set<string>(['default']);
    for (const n of nodes) {
      if (n.pool_group) set.add(n.pool_group);
    }
    return Array.from(set);
  }, [nodes]);

  const filteredNodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return nodes.filter((n) => {
      if (modeFilter !== 'all' && n.worker_mode !== modeFilter) return false;
      if (groupFilter !== 'all' && n.pool_group !== groupFilter) return false;
      if (statusFilter === 'healthy' && n.pool_state !== 'online' && n.pool_state !== 'busy') return false;
      if (
        statusFilter === 'alert' &&
        n.pool_state !== 'need_auth' &&
        n.pool_state !== 'low_credits' &&
        n.pool_state !== 'cooling'
      ) {
        return false;
      }
      if (statusFilter === 'offline' && n.connected) return false;
      if (q) {
        const hay = `${n.name} ${n.ip_address || ''} ${n.google_email || ''} ${n.pool_group}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [nodes, modeFilter, groupFilter, statusFilter, searchQuery]);

  const poolModeNodes = useMemo(() => nodes.filter((n) => n.worker_mode === 'pool'), [nodes]);
  const personalModeCount = nodes.length - poolModeNodes.length;

  const todayTotal = (summary?.todaySuccess || 0) + (summary?.todayFail || 0);
  const successRateLabel =
    todayTotal > 0 ? `${Math.round(((summary?.todaySuccess || 0) / todayTotal) * 100)}%` : '—';

  const copyText = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {}
  };

  const patchNode = async (id: string, body: Record<string, unknown>) => {
    setBusyActionId(id);
    try {
      const res = await fetch(`/api/admin/pool/nodes/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (res.ok) {
        await fetchPoolData();
      }
    } finally {
      setBusyActionId(null);
    }
  };

  const showNotice = useCallback((type: 'success' | 'warning' | 'error', text: string) => {
    setProbeNotice({ type, text });
  }, []);

  useEffect(() => {
    if (!probeNotice) return;
    const t = setTimeout(() => setProbeNotice(null), 6500);
    return () => clearTimeout(t);
  }, [probeNotice]);

  const probeNode = async (id: string, allowLaunch = true, bringToFront = true) => {
    const targetNode = nodes.find((n) => n.id === id);
    const label = targetNode?.name || '该节点';
    setProbingIds((prev) => new Set(prev).add(id));
    try {
      const res = await fetch(`/api/admin/pool/nodes/${encodeURIComponent(id)}/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowLaunch, allowMenuPeek: true, bringToFront })
      });
      const data = await res.json().catch(() => ({} as any));
      if (!res.ok) {
        showNotice('error', `${label} 检测失败：${data?.error || `HTTP ${res.status}`}`);
      } else if (data?.mode === 'local') {
        const p = data?.probe;
        if (!p) {
          showNotice('warning', `${label} 正在进行上一轮检测，请稍后刷新查看结果`);
        } else if (!p.browserConnected) {
          showNotice('error', `${label} 未能连接到受控 Chrome（端口 9222），请确认本机已安装 Google Chrome`);
        } else if (p.needsAuth) {
          showNotice('warning', `${label} 已打开 Flow，检测到需要重新登录或人机验证`);
        } else if (typeof p.credits === 'number') {
          showNotice('success', `${label} 检测完成：当前剩余积分 ${p.credits.toLocaleString()}${data?.poolState === 'low_credits' ? '（低于阈值）' : '（已可正常接单）'}`);
        } else {
          showNotice('warning', `${label} 已打开 Flow 页面，但暂未读到积分，请确认页面已登录并加载完成后重试`);
        }
      } else {
        showNotice('success', `已通知远程节点「${label}」拉起 Flow 并核验积分，结果将在几秒内自动刷新`);
      }
      await fetchPoolData();
      setTimeout(() => {
        void fetchPoolData();
        setProbingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, data?.mode === 'remote' ? 4500 : 1200);
    } catch (err: any) {
      showNotice('error', `${label} 检测请求异常：${err?.message || '网络错误'}`);
      setProbingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const probeAllOnline = async () => {
    const online = nodes.filter((n) => n.connected);
    for (const n of online) {
      void probeNode(n.id, true, false);
    }
  };

  const openScreenshot = async (node: PoolNode) => {
    setScreenshot({ node, loading: true });
    try {
      const res = await fetch(`/api/admin/pool/nodes/${encodeURIComponent(node.id)}/screenshot`, {
        method: 'POST'
      });
      const data = await res.json();
      if (res.ok && data.ok && data.imageBase64) {
        setScreenshot({
          node,
          loading: false,
          imageBase64: data.imageBase64,
          url: data.url,
          title: data.title,
          capturedAt: data.capturedAt
        });
      } else {
        setScreenshot({
          node,
          loading: false,
          error: data.error || '未能获取该节点的浏览器画面'
        });
      }
    } catch (err: any) {
      setScreenshot({
        node,
        loading: false,
        error: err?.message || '截屏请求失败'
      });
    }
  };

  const handleCreateNode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createForm.name.trim()) return;
    const res = await fetch('/api/admin/pool/nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createForm)
    });
    const data = await res.json();
    if (res.ok && data.node) {
      setShowCreateModal(false);
      setCreatedConfigNode(data.node);
      setCreateForm({
        name: '',
        poolGroup: 'default',
        flowConcurrency: 2,
        lowCreditThreshold: 20,
        googleEmail: '',
        workerMode: 'pool'
      });
      void fetchPoolData();
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingNode) return;
    await patchNode(editingNode.id, editForm);
    setEditingNode(null);
  };

  const handleDeleteNode = async (node: PoolNode) => {
    if (!window.confirm(`确定删除节点「${node.name}」吗？该节点的连接凭证将立即失效。`)) return;
    setBusyActionId(node.id);
    try {
      const res = await fetch(`/api/admin/workers/${encodeURIComponent(node.id)}`, { method: 'DELETE' });
      if (res.ok) await fetchPoolData();
    } finally {
      setBusyActionId(null);
    }
  };

  const sendChromeLaunch = async (nodeId: string) => {
    setBusyActionId(nodeId);
    try {
      await fetch(`/api/admin/workers/${encodeURIComponent(nodeId)}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'launch_chrome' })
      });
      setTimeout(() => void probeNode(nodeId, true), 2000);
    } finally {
      setBusyActionId(null);
    }
  };

  const handleOpenFlow = async (node: PoolNode) => {
    setBusyActionId(node.id);
    try {
      await fetch(`/api/admin/pool/nodes/${encodeURIComponent(node.id)}/open-flow`, {
        method: 'POST'
      });
      setTimeout(() => void fetchPoolData(), 2000);
    } finally {
      setBusyActionId(null);
    }
  };

  const handleRestartBrowser = async (node: PoolNode) => {
    setBusyActionId(node.id);
    try {
      await fetch(`/api/admin/pool/nodes/${encodeURIComponent(node.id)}/restart-browser`, {
        method: 'POST'
      });
      await fetchPoolData();
    } finally {
      setBusyActionId(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-xl px-5 py-4">
        <div>
          <h2 className="text-lg font-bold text-slate-900">AI 视频账号池监控</h2>
          <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
            不区分服务器、本地电脑或虚拟机，任意电脑均可接入统一调度与故障切换
            {lastUpdatedAt ? ` · 上次刷新 ${formatTimeShort(lastUpdatedAt)}` : ''}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={probeAllOnline}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition whitespace-nowrap cursor-pointer"
          >
            <RefreshCw size={14} />
            检测全部在线账号
          </button>
          <button
            type="button"
            onClick={() => {
              setDeployModalTab('auto');
              setShowCreateModal(true);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition whitespace-nowrap cursor-pointer"
          >
            <Plus size={14} />
            一键接入新电脑
          </button>
        </div>
      </div>

      {probeNotice && (
        <div
          className={`flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl border text-xs font-medium ${
            probeNotice.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : probeNotice.type === 'warning'
              ? 'bg-amber-50 border-amber-200 text-amber-800'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          <span>{probeNotice.text}</span>
          <button
            type="button"
            onClick={() => setProbeNotice(null)}
            className="text-current opacity-60 hover:opacity-100 cursor-pointer shrink-0"
            aria-label="关闭提示"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Pending Computer Enrollment Approvals */}
      {enrollments.length > 0 && (
        <div className="bg-amber-50/70 border border-amber-200 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-bold text-amber-900">
              <Server size={15} className="text-amber-700" />
              <span>待确认的新电脑入池申请（{enrollments.length}）</span>
            </div>
            <span className="text-[11px] text-amber-800">
              点击「确认入池」后，系统将自动下发凭证至该电脑并立即上线接单
            </span>
          </div>

          <div className="space-y-2.5">
            {enrollments.map((item) => {
              const draft = enrollmentDrafts[item.id] || {
                name: item.node_name,
                poolGroup: item.pool_group || 'default',
                flowConcurrency: item.flow_concurrency || 2
              };
              const isBusy = busyActionId === item.id;
              return (
                <div
                  key={item.id}
                  className="bg-white border border-amber-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={draft.name}
                        onChange={(e) =>
                          setEnrollmentDrafts((prev) => ({
                            ...prev,
                            [item.id]: { ...draft, name: e.target.value }
                          }))
                        }
                        className="px-2.5 py-1 text-xs font-bold text-slate-900 border border-slate-200 rounded-md w-44 outline-none focus:border-slate-500"
                      />
                      <span className="text-xs font-mono text-slate-600">
                        {item.google_email || '暂未识别到 Google 邮箱'}
                      </span>
                      {item.credits !== null && (
                        <span className="text-xs text-slate-700 tabular-nums">
                          · 积分 {item.credits.toLocaleString()}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500 tabular-nums">
                      主机名 {item.hostname || '—'} · IP {item.ip_address || '—'} · 申请时间 {formatTimeShort(item.updated_at)}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <input
                      type="text"
                      value={draft.poolGroup}
                      onChange={(e) =>
                        setEnrollmentDrafts((prev) => ({
                          ...prev,
                          [item.id]: { ...draft, poolGroup: e.target.value }
                        }))
                      }
                      placeholder="分组"
                      className="w-24 px-2 py-1.5 text-xs border border-slate-200 rounded-md outline-none focus:border-slate-500"
                      title="号池分组"
                    />
                    <select
                      value={draft.flowConcurrency}
                      onChange={(e) =>
                        setEnrollmentDrafts((prev) => ({
                          ...prev,
                          [item.id]: { ...draft, flowConcurrency: Number(e.target.value) }
                        }))
                      }
                      className="px-2 py-1.5 text-xs border border-slate-200 rounded-md bg-white outline-none"
                    >
                      <option value={1}>1 并发</option>
                      <option value={2}>2 并发</option>
                      <option value={3}>3 并发</option>
                      <option value={4}>4 并发</option>
                      <option value={5}>5 并发</option>
                    </select>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleApproveEnrollment(item)}
                      className="inline-flex items-center gap-1 px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md transition cursor-pointer"
                    >
                      <Check size={13} />
                      确认入池
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleRejectEnrollment(item.id)}
                      className="px-2.5 py-1.5 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-red-50 hover:text-red-600 disabled:opacity-50 rounded-md transition cursor-pointer"
                    >
                      拒绝
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 4 KPI Metrics Grid — single elevation, tabular-nums */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">号池在线可用节点</div>
          <div className="mt-2 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-bold text-slate-900">
              {summary?.healthyNodes ?? 0}
            </span>
            <span className="text-sm text-slate-400">/ {summary?.totalNodes ?? 0} 台</span>
          </div>
          <div className="mt-1.5 text-xs text-slate-500 tabular-nums">
            已连接 {summary?.onlineNodes ?? 0} · 繁忙 {summary?.busyNodes ?? 0} · 离线{' '}
            {Math.max(0, (summary?.totalNodes ?? 0) - (summary?.onlineNodes ?? 0))}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">并发槽位占用</div>
          <div className="mt-2 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-bold text-slate-900">
              {summary?.activeSlots ?? 0}
            </span>
            <span className="text-sm text-slate-400">/ {summary?.totalSlots ?? 0} 槽位</span>
          </div>
          <div className="mt-1.5 text-xs text-emerald-700 font-medium tabular-nums">
            当前空闲可接单：{summary?.freeSlots ?? 0} 个并发槽位
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">号池剩余总积分</div>
          <div className="mt-2 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-bold text-slate-900">
              {summary?.totalCredits !== null && summary?.totalCredits !== undefined
                ? summary.totalCredits.toLocaleString()
                : '待检测'}
            </span>
            {summary?.totalCredits !== null && summary?.totalCredits !== undefined && (
              <span className="text-xs text-slate-400">credits</span>
            )}
          </div>
          <div className="mt-1.5 text-xs text-slate-500">
            低于阈值自动停派并切换其他在线电脑
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">异常告警 · 今日成功率</div>
          <div className="mt-2 flex items-baseline gap-3 tabular-nums">
            <span
              className={`text-2xl font-bold ${
                (summary?.alertNodes ?? 0) > 0 ? 'text-red-600' : 'text-emerald-600'
              }`}
            >
              {summary?.alertNodes ?? 0} 告警
            </span>
            <span className="text-sm font-semibold text-slate-700">成功率 {successRateLabel}</span>
          </div>
          <div className="mt-1.5 text-xs text-slate-500 tabular-nums">
            今日成功 {summary?.todaySuccess ?? 0} · 失败 {summary?.todayFail ?? 0}
          </div>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {/* Mode segmented tabs */}
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setModeFilter('pool')}
              className={`px-3 py-1.5 rounded-md font-semibold transition cursor-pointer ${
                modeFilter === 'pool' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              号池节点 ({poolModeNodes.length})
            </button>
            <button
              type="button"
              onClick={() => setModeFilter('personal')}
              className={`px-3 py-1.5 rounded-md font-semibold transition cursor-pointer ${
                modeFilter === 'personal' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              未入池电脑 ({personalModeCount})
            </button>
            <button
              type="button"
              onClick={() => setModeFilter('all')}
              className={`px-3 py-1.5 rounded-md font-semibold transition cursor-pointer ${
                modeFilter === 'all' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              全部 ({nodes.length})
            </button>
          </div>

          {/* Status segmented filter */}
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
            {(
              [
                ['all', '全部状态'],
                ['healthy', '在线可用'],
                ['alert', '异常告警'],
                ['offline', '离线']
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setStatusFilter(val)}
                className={`px-2.5 py-1.5 rounded-md font-medium transition cursor-pointer ${
                  statusFilter === val ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Pool Group filter */}
          <select
            value={groupFilter}
            onChange={(e) => setGroupFilter(e.target.value)}
            className="text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 outline-none focus:border-slate-400"
          >
            <option value="all">全部号池分组</option>
            {poolGroups.map((g) => (
              <option key={g} value={g}>
                分组：{g === 'default' ? 'default（公共池）' : g}
              </option>
            ))}
          </select>
        </div>

        <div className="relative min-w-[200px] flex-1 sm:flex-initial">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索节点名 / 邮箱 / IP..."
            className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg outline-none focus:bg-white focus:border-slate-400"
          />
        </div>
      </div>

      {/* Node Cards Grid */}
      {loading ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
          {[1, 2, 3].map((i) => (
            <div key={i} className="bg-white border border-slate-200 rounded-xl p-5 h-56 animate-pulse">
              <div className="h-4 bg-slate-100 rounded w-1/3 mb-3" />
              <div className="h-3 bg-slate-100 rounded w-2/3 mb-6" />
              <div className="h-2 bg-slate-100 rounded w-full mb-4" />
              <div className="h-8 bg-slate-100 rounded w-full mt-8" />
            </div>
          ))}
        </div>
      ) : filteredNodes.length === 0 ? (
        <div className="bg-white border border-dashed border-slate-300 rounded-xl py-14 px-6 text-center">
          <Server size={32} className="mx-auto text-slate-300 mb-3" />
          <p className="text-sm font-semibold text-slate-700">
            {nodes.length === 0 ? '尚未配置任何号池节点' : '当前筛选条件下没有匹配的电脑节点'}
          </p>
          <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
            {nodes.length === 0
              ? '本机服务器可直接参与号池调度；也可以点击下方按钮，将任意 Windows 电脑或虚拟机一键加入号池。'
              : '您可以切换上方筛选条件，或在「未入池电脑」列表中将已有在线机器一键切换为「加入号池」。'}
          </p>
          <div className="mt-4 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => {
                setDeployModalTab('auto');
                setShowCreateModal(true);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition cursor-pointer"
            >
              <Plus size={14} />
              一键接入新电脑
            </button>
            {modeFilter === 'pool' && personalModeCount > 0 && (
              <button
                type="button"
                onClick={() => setModeFilter('personal')}
                className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition cursor-pointer"
              >
                查看未入池的 {personalModeCount} 台电脑
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
          {filteredNodes.map((node) => {
            const meta = STATE_META[node.pool_state] || STATE_META.offline;
            const slotLimit = Math.max(1, Math.min(node.flow_concurrency, node.supported_concurrency || node.flow_concurrency));
            const slotPct = Math.min(100, Math.round((node.active_slots / slotLimit) * 100));
            const isLowCredits =
              node.credits !== null && node.credits < node.low_credit_threshold;
            const isAlert =
              node.pool_state === 'need_auth' ||
              node.pool_state === 'low_credits' ||
              node.pool_state === 'cooling';
            const isProbing = probingIds.has(node.id);
            const isBusy = busyActionId === node.id;

            return (
              <div
                key={node.id}
                className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col justify-between gap-3.5"
              >
                {/* Header */}
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-bold text-slate-900 truncate">{node.name}</h3>
                        {node.is_local_server && (
                          <span className="text-[11px] font-semibold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded shrink-0">
                            本机服务器
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-xs text-slate-500 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
                        <span>{node.worker_mode === 'pool' ? '已入池' : '未入池'}</span>
                        <span>·</span>
                        <span>分组 {node.pool_group}</span>
                        <span>·</span>
                        <span className="font-mono">{node.ip_address || '未连接'}</span>
                      </div>
                    </div>

                    <div className={`inline-flex items-center gap-1.5 text-xs font-semibold shrink-0 ${meta.textClass}`}>
                      <span className={`w-2 h-2 rounded-full ${meta.dotClass}`} />
                      <span>{meta.label}</span>
                    </div>
                  </div>

                  {/* Google Account & Credits & Stats */}
                  <div className="mt-3 pt-3 border-t border-slate-100 space-y-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 shrink-0">Flow 账号</span>
                      <span className="font-mono text-slate-800 truncate">
                        {node.google_email || '待检测 / 未登录'}
                      </span>
                    </div>

                    {/* Concurrency Slots Bar */}
                    <div>
                      <div className="flex items-center justify-between mb-1 tabular-nums">
                        <span className="text-slate-500">并发槽位</span>
                        <span className="font-semibold text-slate-800">
                          {node.active_slots} / {slotLimit}
                          {node.connected && node.supported_concurrency < node.flow_concurrency
                            ? ' (旧客户端上限1)'
                            : ''}
                        </span>
                      </div>
                      <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className={`h-full transition-all duration-300 ${
                            slotPct >= 100 ? 'bg-blue-600' : 'bg-emerald-600'
                          }`}
                          style={{ width: `${slotPct}%` }}
                        />
                      </div>
                      {node.active_summary && (
                        <div className="mt-1 text-[11px] text-blue-700 truncate">{node.active_summary}</div>
                      )}
                    </div>

                    {/* Credits + Daily Stats */}
                    <div className="flex items-center justify-between gap-2 tabular-nums">
                      <div>
                        <span className="text-slate-500">剩余积分：</span>
                        <span
                          className={`font-semibold ${
                            isLowCredits ? 'text-amber-700' : 'text-slate-900'
                          }`}
                        >
                          {node.credits !== null ? node.credits.toLocaleString() : '未读取'}
                        </span>
                        <span className="text-slate-400 ml-1">(阈值 {node.low_credit_threshold})</span>
                      </div>
                      <div className="text-slate-600 shrink-0">
                        今日 <span className="text-emerald-700 font-semibold">{node.success_count}</span> /{' '}
                        <span className={node.fail_count > 0 ? 'text-red-600 font-semibold' : 'text-slate-500'}>
                          {node.fail_count}
                        </span>
                        {(node.recovery_count ?? 0) > 0 && (
                          <span className="ml-1.5 text-sky-700 font-medium" title="受控浏览器自动安全重启自愈次数">
                            · 自愈 {node.recovery_count}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Self-Healing Recovering Notice */}
                    {node.pool_state === 'recovering' && (
                      <div className="rounded-lg border border-sky-200 bg-sky-50/80 px-3 py-2 text-xs text-sky-800 flex items-start gap-2">
                        <RefreshCw size={13} className="shrink-0 mt-0.5 text-sky-600 animate-spin" />
                        <span className="break-words">
                          {node.last_error || '正在等待当前并发结束后安全重启受控浏览器，完成后将自动恢复接单...'}
                        </span>
                      </div>
                    )}

                    {/* Alert / Error Box */}
                    {node.pool_state !== 'recovering' && (isAlert || node.last_error) && (
                      <div className="rounded-lg border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-800 space-y-1.5">
                        <div className="flex items-start gap-1.5">
                          <AlertTriangle size={14} className="shrink-0 mt-0.5 text-red-600" />
                          <span className="break-words">
                            {node.pool_state === 'cooling' && node.cooling_remaining_sec > 0
                              ? `触发限流冷却中，剩余 ${node.cooling_remaining_sec} 秒自动恢复${node.last_error ? `（${node.last_error}）` : ''}`
                              : node.last_error || meta.label}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 pt-0.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void patchNode(node.id, { resetAlert: true, is_disabled: false })}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-white border border-red-200 text-red-700 hover:bg-red-100 rounded transition cursor-pointer"
                          >
                            <RotateCcw size={12} />
                            已修复，恢复接单
                          </button>
                          {node.connected && (
                            <button
                              type="button"
                              onClick={() => void openScreenshot(node)}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 rounded transition cursor-pointer"
                            >
                              <Camera size={12} />
                              查看现场画面
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Controls Footer */}
                <div className="pt-3 border-t border-slate-100 space-y-2">
                  {/* Inline Concurrency & Mode Quick Controls */}
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-1">
                      <span className="text-slate-500 mr-1">并发:</span>
                      {[1, 2, 3, 4, 5].map((c) => (
                        <button
                          key={c}
                          type="button"
                          disabled={isBusy}
                          onClick={() => void patchNode(node.id, { flow_concurrency: c })}
                          className={`w-6 h-6 rounded text-xs font-semibold tabular-nums transition cursor-pointer ${
                            node.flow_concurrency === c
                              ? 'bg-slate-900 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                        >
                          {c}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() =>
                        void patchNode(node.id, {
                          worker_mode: node.worker_mode === 'pool' ? 'personal' : 'pool'
                        })
                      }
                      className="text-[11px] font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2 cursor-pointer"
                    >
                      {node.worker_mode === 'pool' ? '移出号池' : '加入号池'}
                    </button>
                  </div>

                  {/* Action Buttons */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void patchNode(node.id, { is_disabled: node.is_disabled ? 0 : 1 })}
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border transition cursor-pointer ${
                        node.is_disabled
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100'
                          : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {node.is_disabled ? <Play size={12} /> : <Pause size={12} />}
                      {node.is_disabled ? '恢复' : '暂停'}
                    </button>

                    <button
                      type="button"
                      disabled={!node.connected || isProbing}
                      onClick={() => void probeNode(node.id, true, true)}
                      title="拉起/置前受控 Flow 浏览器并实时核验登录与积分余额"
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
                    >
                      <RefreshCw size={12} className={isProbing ? 'animate-spin' : ''} />
                      检测
                    </button>

                    <button
                      type="button"
                      disabled={!node.connected}
                      onClick={() => void openScreenshot(node)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
                    >
                      <Camera size={12} />
                      截屏
                    </button>

                    <button
                      type="button"
                      disabled={!node.connected || isBusy}
                      onClick={() => void handleOpenFlow(node)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
                      title="在该电脑上打开 / 切换 Google Flow 浏览器窗口"
                    >
                      <ExternalLink size={12} />
                      打开 Flow
                    </button>

                    <button
                      type="button"
                      disabled={!node.connected || isBusy || node.pool_state === 'recovering'}
                      onClick={() => void handleRestartBrowser(node)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-sky-50 hover:border-sky-200 hover:text-sky-700 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
                      title="等待当前并发任务结束后，仅安全重启该节点的受控 Flow 浏览器并自动恢复接单（不影响用户日常浏览器）"
                    >
                      <RotateCcw size={12} className={node.pool_state === 'recovering' ? 'animate-spin' : ''} />
                      重启浏览器
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setEditingNode(node);
                        setEditForm({
                          name: node.name,
                          pool_group: node.pool_group || 'default',
                          flow_concurrency: node.flow_concurrency || 2,
                          low_credit_threshold: node.low_credit_threshold ?? 20,
                          google_email: node.google_email || '',
                          worker_mode: node.worker_mode
                        });
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition cursor-pointer"
                    >
                      <Edit3 size={12} />
                      配置
                    </button>

                    {!node.is_local_server && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            setCreatedConfigNode({
                              name: node.name,
                              token: node.token,
                              pool_group: node.pool_group,
                              flow_concurrency: node.flow_concurrency,
                              worker_mode: node.worker_mode
                            })
                          }
                          className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 transition cursor-pointer"
                          title="查看节点 config.json 部署配置"
                        >
                          <Copy size={12} />
                        </button>

                        <button
                          type="button"
                          onClick={() => void handleDeleteNode(node)}
                          className="ml-auto inline-flex items-center p-1.5 text-slate-400 hover:text-red-600 rounded-lg hover:bg-red-50 transition cursor-pointer"
                          title="删除节点"
                        >
                          <Trash2 size={14} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Live Screenshot Modal */}
      {screenshot && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white border border-slate-200 rounded-xl shadow-xl w-full max-w-4xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200">
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-slate-900 truncate">
                  远程浏览器画面 · {screenshot.node.name}
                </h3>
                <p className="text-xs text-slate-500 truncate tabular-nums mt-0.5">
                  {screenshot.url || '正在读取当前 Flow 浏览器标签页...'}
                  {screenshot.capturedAt ? ` · 截屏时间 ${formatTimeShort(screenshot.capturedAt)}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={screenshot.loading}
                  onClick={() => void openScreenshot(screenshot.node)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw size={13} className={screenshot.loading ? 'animate-spin' : ''} />
                  重新截屏
                </button>
                <button
                  type="button"
                  onClick={() => void sendChromeLaunch(screenshot.node.id)}
                  className="px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  拉起浏览器
                </button>
                <button
                  type="button"
                  onClick={() => setScreenshot(null)}
                  className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            <div className="bg-slate-950 flex items-center justify-center min-h-[360px] max-h-[75vh] overflow-auto p-3">
              {screenshot.loading ? (
                <div className="text-center text-slate-300 text-xs space-y-2 py-16">
                  <RefreshCw size={24} className="mx-auto animate-spin text-slate-400" />
                  <p>正在通过虚拟机节点截取实时浏览器画面...</p>
                </div>
              ) : screenshot.imageBase64 ? (
                <img
                  src={`data:image/jpeg;base64,${screenshot.imageBase64}`}
                  alt={`${screenshot.node.name} live browser screenshot`}
                  className="max-w-full max-h-[70vh] rounded border border-slate-800 object-contain"
                />
              ) : (
                <div className="text-center text-slate-300 text-xs space-y-2 py-16 max-w-md">
                  <AlertTriangle size={24} className="mx-auto text-amber-400" />
                  <p className="font-semibold text-white">无法获取画面</p>
                  <p className="text-slate-400">{screenshot.error}</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Deploy / Create VM Pool Node Modal */}
      {showCreateModal && (() => {
        const origin = typeof window !== 'undefined' ? window.location.origin : 'http://your-server:4000';
        const autoInstallCmd = `irm ${origin}/pool_install.ps1 | iex`;
        const enrollUrl = `${origin}/pool-enroll`;
        return (
          <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
            <div className="bg-white border border-slate-200 rounded-xl shadow-xl w-full max-w-lg p-6">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-base font-bold text-slate-900">接入新的号池电脑节点</h3>
                <button type="button" onClick={() => setShowCreateModal(false)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                  <X size={18} />
                </button>
              </div>

              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs mb-4">
                <button
                  type="button"
                  onClick={() => setDeployModalTab('auto')}
                  className={`px-3 py-1.5 rounded-md font-semibold transition cursor-pointer ${
                    deployModalTab === 'auto' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  全自动一键部署（推荐）
                </button>
                <button
                  type="button"
                  onClick={() => setDeployModalTab('manual')}
                  className={`px-3 py-1.5 rounded-md font-semibold transition cursor-pointer ${
                    deployModalTab === 'manual' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  手动生成 config.json
                </button>
              </div>

              {deployModalTab === 'auto' ? (
                <div className="space-y-4 text-xs">
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2 text-slate-700">
                    <div className="font-semibold text-slate-900">任意 Windows 电脑（日常电脑 / 虚拟机 / 云服务器）三步接入：</div>
                    <div>1. 在目标电脑打开 <strong>PowerShell</strong>，粘贴运行下方一键命令（自动装 Node、Chrome、客户端与开机自启；注：<strong>本机服务器已内置在列表中，无需运行此命令</strong>）。</div>
                    <div>2. 自动弹出浏览器后，在 Flow 页面<strong>登录该电脑要使用的 Google 账号</strong>，然后切到向导页点<strong>「申请加入号池」</strong>。</div>
                    <div>3. 回到本监控页顶部，点击<strong>「确认入池」</strong>即可自动下发凭证并开始接单。</div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="font-semibold text-slate-700 inline-flex items-center gap-1.5">
                        <Terminal size={13} />
                        电脑一键部署命令（PowerShell）
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyText(autoInstallCmd, 'auto-cmd')}
                        className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-800 font-semibold cursor-pointer"
                      >
                        {copiedKey === 'auto-cmd' ? <Check size={12} /> : <Copy size={12} />}
                        {copiedKey === 'auto-cmd' ? '已复制命令' : '复制命令'}
                      </button>
                    </div>
                    <pre className="bg-slate-900 text-slate-100 font-mono text-xs p-3.5 rounded-lg overflow-x-auto select-all">
                      {autoInstallCmd}
                    </pre>
                  </div>

                  <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1 border-t border-slate-100">
                    <span>免登录入池向导页：<code className="font-mono text-slate-700">{enrollUrl}</code></span>
                    <button
                      type="button"
                      onClick={() => void copyText(enrollUrl, 'enroll-url')}
                      className="text-slate-600 hover:text-slate-900 font-semibold shrink-0 ml-2 cursor-pointer"
                    >
                      {copiedKey === 'enroll-url' ? '已复制' : '复制链接'}
                    </button>
                  </div>

                  <div className="flex justify-end pt-1">
                    <button
                      type="button"
                      onClick={() => setShowCreateModal(false)}
                      className="px-4 py-2 font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
                    >
                      知道了，等待新电脑申请
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleCreateNode} className="space-y-4 text-xs">
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">节点名称 *</label>
                    <input
                      type="text"
                      required
                      value={createForm.name}
                      onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })}
                      placeholder="例如：账号机-01（华东主力号）"
                      className="w-full px-3 py-2 border border-slate-200 rounded-lg outline-none focus:border-slate-500"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">号池分组</label>
                      <input
                        type="text"
                        value={createForm.poolGroup}
                        onChange={(e) => setCreateForm({ ...createForm, poolGroup: e.target.value })}
                        placeholder="default / vip / teamA"
                        className="w-full px-3 py-2 border border-slate-200 rounded-lg outline-none focus:border-slate-500"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">多标签并发上限</label>
                      <select
                        value={createForm.flowConcurrency}
                        onChange={(e) => setCreateForm({ ...createForm, flowConcurrency: Number(e.target.value) })}
                        className="w-full px-3 py-2 border border-slate-200 rounded-lg bg-white outline-none focus:border-slate-500"
                      >
                        <option value={1}>1（单页串行）</option>
                        <option value={2}>2 并发（推荐）</option>
                        <option value={3}>3 并发（高速）</option>
                        <option value={4}>4 并发（高配）</option>
                        <option value={5}>5 并发（满载）</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">低积分停派阈值</label>
                      <input
                        type="number"
                        min={0}
                        max={100000}
                        value={createForm.lowCreditThreshold}
                        onChange={(e) => setCreateForm({ ...createForm, lowCreditThreshold: Number(e.target.value) })}
                        className="w-full px-3 py-2 border border-slate-200 rounded-lg outline-none focus:border-slate-500 tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">账号备注邮箱（可选）</label>
                      <input
                        type="text"
                        value={createForm.googleEmail}
                        onChange={(e) => setCreateForm({ ...createForm, googleEmail: e.target.value })}
                        placeholder="上线后也会自动识别"
                        className="w-full px-3 py-2 border border-slate-200 rounded-lg outline-none focus:border-slate-500"
                      />
                    </div>
                  </div>

                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setShowCreateModal(false)}
                      className="px-4 py-2 font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="px-4 py-2 font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
                    >
                      创建并生成 config.json
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        );
      })()}

      {/* Edit Node Modal */}
      {editingNode && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white border border-slate-200 rounded-xl shadow-xl w-full max-w-md p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-bold text-slate-900">编辑节点配置 · {editingNode.name}</h3>
              <button type="button" onClick={() => setEditingNode(null)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleSaveEdit} className="space-y-4 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">节点名称</label>
                <input
                  type="text"
                  required
                  value={editForm.name}
                  onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-200 rounded-lg outline-none focus:border-slate-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">节点角色</label>
                  <select
                    value={editForm.worker_mode}
                    onChange={(e) => setEditForm({ ...editForm, worker_mode: e.target.value as 'pool' | 'personal' })}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg bg-white outline-none focus:border-slate-500"
                  >
                    <option value="pool">号池虚拟机（自动调度）</option>
                    <option value="personal">个人电脑（仅绑定用户）</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">号池分组</label>
                  <input
                    type="text"
                    value={editForm.pool_group}
                    onChange={(e) => setEditForm({ ...editForm, pool_group: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg outline-none focus:border-slate-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">多标签并发上限</label>
                  <select
                    value={editForm.flow_concurrency}
                    onChange={(e) => setEditForm({ ...editForm, flow_concurrency: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg bg-white outline-none focus:border-slate-500"
                  >
                    <option value={1}>1（串行）</option>
                    <option value={2}>2 并发</option>
                    <option value={3}>3 并发</option>
                    <option value={4}>4 并发</option>
                    <option value={5}>5 并发</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">低积分阈值</label>
                  <input
                    type="number"
                    min={0}
                    max={100000}
                    value={editForm.low_credit_threshold}
                    onChange={(e) => setEditForm({ ...editForm, low_credit_threshold: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg outline-none focus:border-slate-500 tabular-nums"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Google 账号备注</label>
                <input
                  type="text"
                  value={editForm.google_email}
                  onChange={(e) => setEditForm({ ...editForm, google_email: e.target.value })}
                  placeholder="留空则由节点自动识别"
                  className="w-full px-3 py-2 border border-slate-200 rounded-lg outline-none focus:border-slate-500"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingNode(null)}
                  className="px-4 py-2 font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
                >
                  保存并下发
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Copyable VM config.json Modal */}
      {createdConfigNode && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white border border-slate-200 rounded-xl shadow-xl w-full max-w-lg p-6">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-base font-bold text-slate-900">
                虚拟机部署配置 · {createdConfigNode.name}
              </h3>
              <button
                type="button"
                onClick={() => setCreatedConfigNode(null)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <p className="text-xs text-slate-600 mb-3">
              将以下内容保存为虚拟机 <code className="font-mono bg-slate-100 px-1 py-0.5 rounded">worker_dist/config.json</code>，随后双击 <code className="font-mono bg-slate-100 px-1 py-0.5 rounded">start.bat</code> 即可自动上线加入号池：
            </p>
            <pre className="bg-slate-900 text-slate-100 text-xs font-mono p-4 rounded-lg overflow-x-auto select-all">
              {buildConfigJson(
                createdConfigNode.token,
                createdConfigNode.pool_group,
                createdConfigNode.flow_concurrency,
                createdConfigNode.worker_mode
              )}
            </pre>
            <div className="flex justify-end gap-2 mt-4">
              <button
                type="button"
                onClick={() =>
                  void copyText(
                    buildConfigJson(
                      createdConfigNode.token,
                      createdConfigNode.pool_group,
                      createdConfigNode.flow_concurrency,
                      createdConfigNode.worker_mode
                    ),
                    'config-json'
                  )
                }
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                {copiedKey === 'config-json' ? <Check size={14} /> : <Copy size={14} />}
                {copiedKey === 'config-json' ? '已复制 config.json' : '一键复制 config.json'}
              </button>
              <button
                type="button"
                onClick={() => setCreatedConfigNode(null)}
                className="px-4 py-2 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
