import React, { useEffect, useState, useCallback, useMemo } from 'react';
import {
  X,
  Image as ImageIcon,
  Clapperboard,
  Film,
  Share2,
  SlidersHorizontal,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Download,
  RefreshCw,
  ArrowUpRight,
  Eye,
  EyeOff,
  CheckCircle2,
  AlertTriangle,
  RotateCcw,
} from 'lucide-react';

type SettingsTabId = 'ai_image' | 'ai_video' | 'storyboard_video' | 'xhs_llm' | 'environment';

interface EnvStatusResponse {
  platform: string;
  chrome: {
    found: boolean;
    path: string;
    source: 'custom' | 'auto' | 'missing';
  };
  userDataDir: {
    path: string;
    exists: boolean;
    source: 'custom' | 'auto';
    defaultPath: string;
  };
  systemDownloadsDir: {
    path: string;
    exists: boolean;
    source: 'custom' | 'auto';
    defaultPath: string;
  };
  realesrgan: {
    found: boolean;
    path: string;
    source: 'custom' | 'auto' | 'missing';
  };
}

interface TimingPreset {
  id: 'fast' | 'balanced' | 'conservative';
  label: string;
  summary: string;
  values: {
    pasteMin: number;
    pasteMax: number;
    clickMin: number;
    clickMax: number;
    downloadMin: number;
    downloadMax: number;
    taskMin: number;
    taskMax: number;
    downloadCheckDelay: number;
    downloadRetries: number;
  };
}

const TIMING_PRESETS: TimingPreset[] = [
  {
    id: 'fast',
    label: '极速模式',
    summary: '网络通畅、单机高速跑图',
    values: {
      pasteMin: 3,
      pasteMax: 4,
      clickMin: 5,
      clickMax: 6,
      downloadMin: 90,
      downloadMax: 120,
      taskMin: 3,
      taskMax: 4,
      downloadCheckDelay: 1,
      downloadRetries: 3,
    },
  },
  {
    id: 'balanced',
    label: '稳健默认',
    summary: '速度与稳定性兼顾（推荐）',
    values: {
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
    },
  },
  {
    id: 'conservative',
    label: '保守防风控',
    summary: '随机延迟拉长，降低风控概率',
    values: {
      pasteMin: 8,
      pasteMax: 12,
      clickMin: 12,
      clickMax: 18,
      downloadMin: 180,
      downloadMax: 240,
      taskMin: 10,
      taskMax: 15,
      downloadCheckDelay: 2,
      downloadRetries: 4,
    },
  },
];

interface SystemSettingsModalProps {
  systemConfig: any;
  setSystemConfig: React.Dispatch<React.SetStateAction<any>>;
  isSavingConfig: boolean;
  onSave: () => Promise<{ ok: boolean; error?: string; focusTab?: SettingsTabId } | void>;
  onClose: () => void;
  isSettingUpESRGAN: boolean;
  onSetupRealESRGAN: () => Promise<{ ok: boolean; message: string }>;
  onNavigateToPool: () => void;
}

const NAV_ITEMS: Array<{
  id: SettingsTabId;
  label: string;
  desc: string;
  Icon: React.ComponentType<{ size?: number; className?: string }>;
}> = [
  { id: 'ai_image', label: 'AI 生图', desc: '调度 · 去水印 · 超分', Icon: ImageIcon },
  { id: 'ai_video', label: 'AI 视频', desc: 'Flow 自愈 · 安全重启', Icon: Clapperboard },
  { id: 'storyboard_video', label: '分镜视频合成', desc: '引擎 · 帧率 · BGM', Icon: Film },
  { id: 'xhs_llm', label: '小红书与文案', desc: '大模型 · 提示词 · 主页', Icon: Share2 },
  { id: 'environment', label: '本机运行环境', desc: '自动探测 · 路径覆盖', Icon: SlidersHorizontal },
];

export const SystemSettingsModal: React.FC<SystemSettingsModalProps> = ({
  systemConfig,
  setSystemConfig,
  isSavingConfig,
  onSave,
  onClose,
  isSettingUpESRGAN,
  onSetupRealESRGAN,
  onNavigateToPool,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTabId>('ai_image');
  const [envStatus, setEnvStatus] = useState<EnvStatusResponse | null>(null);
  const [isLoadingEnv, setIsLoadingEnv] = useState(false);

  // Collapsible advanced drawers (all collapsed by default to keep UI crisp)
  const [showWatermarkRoi, setShowWatermarkRoi] = useState(false);
  const [showAdvancedTimings, setShowAdvancedTimings] = useState(false);
  const [showEsrganPathOverride, setShowEsrganPathOverride] = useState(false);
  const [showEnvOverrides, setShowEnvOverrides] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);

  // Inline feedback messages (avoids intrusive window.alert/window.confirm)
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [bgmFeedback, setBgmFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isOpeningBgm, setIsOpeningBgm] = useState(false);
  const [esrganConfirmPending, setEsrganConfirmPending] = useState(false);
  const [esrganFeedback, setEsrganFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const fetchEnvStatus = useCallback(async () => {
    setIsLoadingEnv(true);
    try {
      const res = await fetch('/api/admin/env-status');
      if (res.ok) {
        const data = await res.json();
        setEnvStatus(data);
      }
    } catch (e) {
      console.error('Failed to fetch env status:', e);
    } finally {
      setIsLoadingEnv(false);
    }
  }, []);

  useEffect(() => {
    fetchEnvStatus();
  }, [fetchEnvStatus]);

  // Detect active Gemini timing preset
  const activeTimingPresetId = useMemo(() => {
    const matched = TIMING_PRESETS.find((p) => {
      const v = p.values;
      return (
        Number(systemConfig.pasteMin ?? 5) === v.pasteMin &&
        Number(systemConfig.pasteMax ?? 5) === v.pasteMax &&
        Number(systemConfig.clickMin ?? 8) === v.clickMin &&
        Number(systemConfig.clickMax ?? 8) === v.clickMax &&
        Number(systemConfig.downloadMin ?? 120) === v.downloadMin &&
        Number(systemConfig.downloadMax ?? 120) === v.downloadMax &&
        Number(systemConfig.taskMin ?? 5) === v.taskMin &&
        Number(systemConfig.taskMax ?? 5) === v.taskMax &&
        Number(systemConfig.downloadCheckDelay ?? 1) === v.downloadCheckDelay &&
        Number(systemConfig.downloadRetries ?? 3) === v.downloadRetries
      );
    });
    return matched ? matched.id : 'custom';
  }, [
    systemConfig.pasteMin,
    systemConfig.pasteMax,
    systemConfig.clickMin,
    systemConfig.clickMax,
    systemConfig.downloadMin,
    systemConfig.downloadMax,
    systemConfig.taskMin,
    systemConfig.taskMax,
    systemConfig.downloadCheckDelay,
    systemConfig.downloadRetries,
  ]);

  const applyTimingPreset = (preset: TimingPreset) => {
    setSystemConfig((prev: any) => ({
      ...prev,
      ...preset.values,
    }));
  };

  const handleOpenBgmFolder = async () => {
    setIsOpeningBgm(true);
    setBgmFeedback(null);
    try {
      const res = await fetch('/api/config/open-bgm', { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        setBgmFeedback({
          type: 'success',
          text: `已打开本地目录：${data.path || 'bgm'}`,
        });
      } else {
        setBgmFeedback({
          type: 'error',
          text: data.error || '无法打开背景音乐目录',
        });
      }
    } catch (err: any) {
      setBgmFeedback({
        type: 'error',
        text: err?.message || '请求失败，请检查服务运行状态',
      });
    } finally {
      setIsOpeningBgm(false);
    }
  };

  const handleRunEsrganSetup = async () => {
    setEsrganConfirmPending(false);
    setEsrganFeedback(null);
    const result = await onSetupRealESRGAN();
    setEsrganFeedback({
      type: result.ok ? 'success' : 'error',
      text: result.message,
    });
    if (result.ok) {
      fetchEnvStatus();
    }
  };

  const handleSaveClick = async () => {
    setFeedback(null);
    if (!systemConfig.xhsPrompt || !systemConfig.xhsPrompt.trim()) {
      setActiveTab('xhs_llm');
      setFeedback({ type: 'error', text: '小红书 AI 文案提示词模板不能为空，请填写后再保存。' });
      return;
    }
    const result = await onSave();
    if (result && !result.ok) {
      if (result.focusTab) setActiveTab(result.focusTab);
      setFeedback({ type: 'error', text: result.error || '保存失败，请稍后重试。' });
    }
  };

  const hasEnvManualOverrides = Boolean(
    (systemConfig.chromePath && systemConfig.chromePath.trim()) ||
      (systemConfig.userDataDir && systemConfig.userDataDir.trim()) ||
      (systemConfig.systemDownloadsDir && systemConfig.systemDownloadsDir.trim())
  );

  const handleClearEnvOverrides = () => {
    setSystemConfig((prev: any) => ({
      ...prev,
      chromePath: '',
      userDataDir: '',
      systemDownloadsDir: '',
    }));
    setFeedback({ type: 'info', text: '已清空手动覆盖路径，保存后将完全使用系统自动探测。' });
  };

  const updateNum = (field: string, raw: string, min: number, max: number, fallback: number) => {
    const parsed = parseInt(raw, 10);
    const safe = Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
    setSystemConfig((prev: any) => ({ ...prev, [field]: safe }));
  };

  return (
    <div className="fixed inset-0 bg-slate-950/45 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-5 z-[999]">
      <div className="relative bg-white rounded-2xl shadow-2xl border border-slate-200/90 w-full max-w-4xl h-[min(82vh,690px)] flex flex-col overflow-hidden">
        {/* Saving Overlay */}
        {isSavingConfig && (
          <div className="absolute inset-0 bg-white/80 backdrop-blur-[2px] flex flex-col items-center justify-center z-50">
            <div className="animate-spin rounded-full h-10 w-10 border-[3px] border-blue-600 border-t-transparent mb-3" />
            <p className="text-slate-800 font-medium text-sm">正在保存并同步配置到在线节点...</p>
          </div>
        )}

        {/* Modal Top Bar */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-white shrink-0">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 tracking-tight">系统设置</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              按业务功能分区管理，运行环境支持自动探测与零配置启动
            </p>
          </div>
          <button
            type="button"
            disabled={isSavingConfig}
            onClick={onClose}
            aria-label="关闭系统设置"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors disabled:opacity-40 cursor-pointer"
          >
            <X size={20} />
          </button>
        </div>

        {/* Main Split Body */}
        <div className="flex-1 min-h-0 flex flex-col md:flex-row">
          {/* Left Navigation Sidebar */}
          <nav
            aria-label="系统设置分类"
            className="w-full md:w-56 shrink-0 bg-slate-50/80 border-b md:border-b-0 md:border-r border-slate-200 p-2.5 flex md:flex-col gap-1 overflow-x-auto md:overflow-y-auto"
          >
            {NAV_ITEMS.map(({ id, label, desc, Icon }) => {
              const isActive = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setActiveTab(id);
                    setFeedback(null);
                  }}
                  className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-left transition-colors shrink-0 cursor-pointer ${
                    isActive
                      ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200/90'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100/80'
                  }`}
                >
                  <Icon
                    size={17}
                    className={isActive ? 'text-blue-600 shrink-0' : 'text-slate-400 shrink-0'}
                  />
                  <div className="min-w-0">
                    <div className="text-sm font-medium whitespace-nowrap leading-tight">
                      {label}
                    </div>
                    <div className="hidden md:block text-[11px] text-slate-400 mt-0.5 truncate">
                      {desc}
                    </div>
                  </div>
                </button>
              );
            })}
          </nav>

          {/* Right Settings Content Viewport */}
          <div className="flex-1 min-w-0 overflow-y-auto px-6 py-5 bg-white">
            {/* TAB 1: AI 生图 (Gemini) */}
            {activeTab === 'ai_image' && (
              <div className="divide-y divide-slate-100">
                <div className="pb-4">
                  <h3 className="text-base font-semibold text-slate-900">AI 生图（Gemini）</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    控制「AI 生图任务」、图库一键去水印及 4K 超分增强功能的调度与执行策略。
                  </p>
                </div>

                {/* 1. Scheduling & Concurrency */}
                <section className="py-5 space-y-4">
                  <div className="text-sm font-semibold text-slate-800">任务调度与并发</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">
                        生图任务分配方式
                      </label>
                      <select
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                        value={systemConfig.dispatchStrategy || 'server'}
                        onChange={(e) =>
                          setSystemConfig((prev: any) => ({
                            ...prev,
                            dispatchStrategy: e.target.value,
                          }))
                        }
                      >
                        <option value="server">仅本机主控执行</option>
                        <option value="worker">仅虚拟机子节点执行</option>
                        <option value="all">主控与子节点混合抢单</option>
                      </select>
                      <p className="text-[11px] text-slate-400 mt-1">
                        仅作用于 Gemini 生图任务；AI 视频调度请在任务页或号池监控中配置。
                      </p>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">
                        最大生图并发数
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={20}
                        className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                        value={systemConfig.globalConcurrency ?? 3}
                        onChange={(e) => updateNum('globalConcurrency', e.target.value, 1, 20, 3)}
                      />
                      <p className="text-[11px] text-slate-400 mt-1">
                        同时执行的 Gemini 生图任务上限，建议按机器内存设为 2–5。
                      </p>
                    </div>
                  </div>
                </section>

                {/* 2. Image Quality & Watermark Removal */}
                <section className="py-5 space-y-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-sm font-semibold text-slate-800">成图画质与去水印</div>
                    <button
                      type="button"
                      onClick={() => setShowWatermarkRoi((v) => !v)}
                      className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {showWatermarkRoi ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      去水印探测区微调（默认 {systemConfig.watermarkRoiWPercent ?? 15}% ×{' '}
                      {systemConfig.watermarkRoiHPercent ?? 10}%）
                    </button>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-2">
                      去水印画质模式
                    </label>
                    <div className="grid grid-cols-3 gap-2 p-1 bg-slate-100 rounded-lg">
                      {[
                        { value: 'fastSpeed', label: '极速处理', sub: '耗时最短' },
                        { value: 'performance', label: '性能平衡', sub: '推荐默认' },
                        { value: 'highQuality', label: '高画质保真', sub: '细节更佳' },
                      ].map((opt) => {
                        const active = (systemConfig.imageQuality || 'performance') === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() =>
                              setSystemConfig((prev: any) => ({ ...prev, imageQuality: opt.value }))
                            }
                            className={`px-3 py-2 rounded-md text-center transition-colors cursor-pointer ${
                              active
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            <div className="text-xs font-semibold whitespace-nowrap">{opt.label}</div>
                            <div className="text-[11px] text-slate-400 mt-0.5 whitespace-nowrap">
                              {opt.sub}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {showWatermarkRoi && (
                    <div className="pt-3 mt-1 border-t border-dashed border-slate-200 space-y-3">
                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            右下角探测宽度占比 (%)
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={100}
                            className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                            value={systemConfig.watermarkRoiWPercent ?? 15}
                            onChange={(e) => updateNum('watermarkRoiWPercent', e.target.value, 1, 100, 15)}
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            右下角探测高度占比 (%)
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={100}
                            className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                            value={systemConfig.watermarkRoiHPercent ?? 10}
                            onChange={(e) => updateNum('watermarkRoiHPercent', e.target.value, 1, 100, 10)}
                          />
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setSystemConfig((prev: any) => ({
                            ...prev,
                            watermarkRoiWPercent: 15,
                            watermarkRoiHPercent: 10,
                          }))
                        }
                        className="inline-flex items-center gap-1.5 text-xs text-blue-600 hover:text-blue-700 font-medium cursor-pointer"
                      >
                        <RotateCcw size={12} /> 恢复默认探测比例（15% × 10%）
                      </button>
                    </div>
                  )}
                </section>

                {/* 3. Real-ESRGAN Super Resolution */}
                <section className="py-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-slate-800">
                        画质超分引擎（Real-ESRGAN）
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">
                        用于图库 2 倍 / 4K 超分放大，系统会自动扫描项目目录及系统环境变量。
                      </p>
                    </div>
                    {!esrganConfirmPending ? (
                      <button
                        type="button"
                        disabled={isSettingUpESRGAN}
                        onClick={() => setEsrganConfirmPending(true)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:text-slate-900 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Download size={14} className={isSettingUpESRGAN ? 'animate-bounce' : ''} />
                        {isSettingUpESRGAN ? '正在下载部署中（约 15–30 秒）...' : '一键部署 Windows 离线包'}
                      </button>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-slate-600">将从 GitHub 下载约 25MB：</span>
                        <button
                          type="button"
                          onClick={handleRunEsrganSetup}
                          className="px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 cursor-pointer whitespace-nowrap"
                        >
                          确认部署
                        </button>
                        <button
                          type="button"
                          onClick={() => setEsrganConfirmPending(false)}
                          className="px-2.5 py-1.5 text-xs font-medium rounded-lg text-slate-600 hover:bg-slate-100 cursor-pointer whitespace-nowrap"
                        >
                          取消
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Live detection status line */}
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg bg-slate-50 border border-slate-200/80 text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      {isLoadingEnv ? (
                        <span className="text-slate-400">正在检测超分引擎...</span>
                      ) : envStatus?.realesrgan.found ? (
                        <>
                          <CheckCircle2 size={15} className="text-emerald-600 shrink-0" />
                          <span className="font-medium text-emerald-700 shrink-0">
                            {envStatus.realesrgan.source === 'custom' ? '已就绪（自定义路径）' : '已自动识别就绪'}
                          </span>
                          <span className="text-slate-400">·</span>
                          <span className="font-mono text-slate-600 truncate" title={envStatus.realesrgan.path}>
                            {envStatus.realesrgan.path}
                          </span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle size={15} className="text-amber-600 shrink-0" />
                          <span className="font-medium text-amber-700">
                            未检测到超分程序，可点击右侧按钮一键部署或手动指定路径
                          </span>
                        </>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowEsrganPathOverride((v) => !v)}
                      className="text-xs text-slate-500 hover:text-slate-800 underline underline-offset-2 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      {showEsrganPathOverride ? '收起手动路径' : '手动指定路径'}
                    </button>
                  </div>

                  {esrganFeedback && (
                    <p
                      className={`text-xs ${
                        esrganFeedback.type === 'success' ? 'text-emerald-700' : 'text-red-600'
                      }`}
                    >
                      {esrganFeedback.text}
                    </p>
                  )}

                  {showEsrganPathOverride && (
                    <div className="pt-1">
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        自定义 Real-ESRGAN 执行路径（留空则自动探测）
                      </label>
                      <input
                        type="text"
                        className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                        value={systemConfig.realesrganPath || ''}
                        onChange={(e) =>
                          setSystemConfig((prev: any) => ({
                            ...prev,
                            realesrganPath: e.target.value,
                          }))
                        }
                        placeholder="留空自动搜索，例如: F:\tools\realesrgan-ncnn-vulkan.exe"
                      />
                    </div>
                  )}
                </section>

                {/* 4. Browser Mode & Timing Presets */}
                <section className="py-5 space-y-4">
                  <div className="text-sm font-semibold text-slate-800">生图浏览器与执行节奏</div>

                  <label className="flex items-start gap-3 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                      checked={systemConfig.headless !== false}
                      onChange={(e) =>
                        setSystemConfig((prev: any) => ({ ...prev, headless: e.target.checked }))
                      }
                    />
                    <span className="text-xs leading-relaxed">
                      <span className="font-medium text-slate-800 block">
                        启用后台静默无头模式（仅影响 Gemini 生图浏览器）
                      </span>
                      <span className="text-slate-500">
                        勾选后在后台隐身跑图；取消勾选可显示生图窗口便于排错。Google Flow 视频浏览器始终保持可见，不受此项影响。
                      </span>
                    </span>
                  </label>

                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-700">
                        生图自动化执行节奏
                        {activeTimingPresetId === 'custom' && (
                          <span className="text-blue-600 font-normal ml-2">· 当前为自定义参数</span>
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowAdvancedTimings((v) => !v)}
                        className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        {showAdvancedTimings ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        {showAdvancedTimings ? '收起高级时间微调' : '高级时间微调（6 项）'}
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 p-1 bg-slate-100 rounded-lg">
                      {TIMING_PRESETS.map((preset) => {
                        const isActive = activeTimingPresetId === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => applyTimingPreset(preset)}
                            className={`px-3 py-2 rounded-md text-left transition-colors cursor-pointer ${
                              isActive
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            <div className="text-xs font-semibold whitespace-nowrap">
                              {preset.label}
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                              {preset.summary}
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {showAdvancedTimings && (
                      <div className="pt-3 mt-2 border-t border-dashed border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            粘贴图片后等待（秒，最小 / 最大）
                          </label>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              min={1}
                              max={120}
                              className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                              value={systemConfig.pasteMin ?? 5}
                              onChange={(e) => updateNum('pasteMin', e.target.value, 1, 120, 5)}
                            />
                            <span className="text-slate-400 text-xs">至</span>
                            <input
                              type="number"
                              min={1}
                              max={120}
                              className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                              value={systemConfig.pasteMax ?? 5}
                              onChange={(e) => updateNum('pasteMax', e.target.value, 1, 120, 5)}
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            图片出现后等待（秒，最小 / 最大）
                          </label>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              min={1}
                              max={120}
                              className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                              value={systemConfig.clickMin ?? 8}
                              onChange={(e) => updateNum('clickMin', e.target.value, 1, 120, 8)}
                            />
                            <span className="text-slate-400 text-xs">至</span>
                            <input
                              type="number"
                              min={1}
                              max={120}
                              className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                              value={systemConfig.clickMax ?? 8}
                              onChange={(e) => updateNum('clickMax', e.target.value, 1, 120, 8)}
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            下载超时等待（秒，最小 / 最大）
                          </label>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              min={15}
                              max={600}
                              className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                              value={systemConfig.downloadMin ?? 120}
                              onChange={(e) => updateNum('downloadMin', e.target.value, 15, 600, 120)}
                            />
                            <span className="text-slate-400 text-xs">至</span>
                            <input
                              type="number"
                              min={15}
                              max={600}
                              className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                              value={systemConfig.downloadMax ?? 120}
                              onChange={(e) => updateNum('downloadMax', e.target.value, 15, 600, 120)}
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            任务间隔等待（秒，最小 / 最大）
                          </label>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              min={1}
                              max={120}
                              className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                              value={systemConfig.taskMin ?? 5}
                              onChange={(e) => updateNum('taskMin', e.target.value, 1, 120, 5)}
                            />
                            <span className="text-slate-400 text-xs">至</span>
                            <input
                              type="number"
                              min={1}
                              max={120}
                              className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                              value={systemConfig.taskMax ?? 5}
                              onChange={(e) => updateNum('taskMax', e.target.value, 1, 120, 5)}
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            点击下载后检测延迟（秒）
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={30}
                            className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                            value={systemConfig.downloadCheckDelay ?? 1}
                            onChange={(e) => updateNum('downloadCheckDelay', e.target.value, 1, 30, 1)}
                          />
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">
                            图片下载重试次数
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={10}
                            className="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums border border-slate-200 rounded-lg"
                            value={systemConfig.downloadRetries ?? 3}
                            onChange={(e) => updateNum('downloadRetries', e.target.value, 1, 10, 3)}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </section>
              </div>
            )}

            {/* TAB 2: AI 视频 (Google Flow) */}
            {activeTab === 'ai_video' && (
              <div className="divide-y divide-slate-100">
                <div className="pb-4">
                  <h3 className="text-base font-semibold text-slate-900">AI 视频（Google Flow）</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    控制单机与多节点号池执行 AI 视频任务时的分级自愈重试、安全重启与内存维护策略。
                  </p>
                </div>

                {/* 1. Tiered Self-Healing & Retry */}
                <section className="py-5 space-y-4">
                  <div className="text-sm font-semibold text-slate-800">单任务自愈与故障恢复</div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">
                        自动重试上限（次）
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={5}
                        className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                        value={systemConfig.aiVideoMaxAutoRetries ?? 2}
                        onChange={(e) => updateNum('aiVideoMaxAutoRetries', e.target.value, 0, 5, 2)}
                      />
                      <p className="text-[11px] text-slate-400 mt-1">
                        推荐 2 次：先页内刷新恢复，仍异常则排空重启受控浏览器或秒切健康节点；填 0 关闭。
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">
                        空闲定期重启浏览器阈值（条）
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={500}
                        className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                        value={systemConfig.aiVideoIdleRestartThreshold ?? 40}
                        onChange={(e) =>
                          updateNum('aiVideoIdleRestartThreshold', e.target.value, 0, 500, 40)
                        }
                      />
                      <p className="text-[11px] text-slate-400 mt-1">
                        节点累计完成该条数且完全空闲时，静默重启受控浏览器释放内存；填 0 关闭。
                      </p>
                    </div>
                  </div>

                  <label className="flex items-start gap-3 p-3.5 rounded-lg bg-slate-50 border border-slate-200/80 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                      checked={systemConfig.aiVideoAutoRestartBrowser !== false}
                      onChange={(e) =>
                        setSystemConfig((prev: any) => ({
                          ...prev,
                          aiVideoAutoRestartBrowser: e.target.checked,
                        }))
                      }
                    />
                    <span className="text-xs leading-relaxed">
                      <span className="font-semibold text-slate-900 block">
                        允许异常时自动安全重启受控 Chrome
                      </span>
                      <span className="text-slate-500">
                        仅精确重启受控调试端口（9223 / 9222）对应的浏览器进程，绝不影响您的日常 Chrome；自动等待同机并发渲染结束后再重启，并启用阶段防重机制避免重复扣积分。
                      </span>
                    </span>
                  </label>
                </section>

                {/* 2. Pool Governance Quick Link */}
                <section className="py-5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 rounded-lg bg-slate-50 border border-slate-200/80">
                    <div>
                      <div className="text-sm font-medium text-slate-800">
                        多节点账号池与并发分组
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">
                        各台机器的单机并发上限、所属队列分组、熔断状态及手动重启浏览器请在「虚拟机号池监控」直接操作。
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onNavigateToPool();
                      }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-white border border-slate-200 text-slate-700 hover:text-blue-600 hover:border-blue-300 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                    >
                      前往号池监控 <ArrowUpRight size={14} />
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* TAB 3: 分镜视频合成 */}
            {activeTab === 'storyboard_video' && (
              <div className="divide-y divide-slate-100">
                <div className="pb-4">
                  <h3 className="text-base font-semibold text-slate-900">分镜视频合成</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    控制「分镜视频合成」的渲染引擎、输出帧率、压缩码率以及本地背景音乐素材目录。
                  </p>
                </div>

                {/* 1. Render Engine */}
                <section className="py-5 space-y-3">
                  <div className="text-sm font-semibold text-slate-800">渲染引擎方案</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {[
                      {
                        value: 'client',
                        title: '客户端 GPU 渲染（WebCodecs · 推荐）',
                        desc: '调用本机显卡硬编解码，秒级完成 1080P/2K 合成，不占服务器 CPU。',
                      },
                      {
                        value: 'server',
                        title: '服务端 FFmpeg 渲染',
                        desc: '在服务器端按单通道排队依次合成，兼容性广，适合无硬解环境的浏览器。',
                      },
                    ].map((opt) => {
                      const active = (systemConfig.videoRenderScheme || 'server') === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() =>
                            setSystemConfig((prev: any) => ({
                              ...prev,
                              videoRenderScheme: opt.value,
                            }))
                          }
                          className={`p-3.5 rounded-lg border text-left transition-colors cursor-pointer ${
                            active
                              ? 'border-blue-600 bg-blue-50/40'
                              : 'border-slate-200 bg-white hover:border-slate-300'
                          }`}
                        >
                          <div
                            className={`text-xs font-semibold ${
                              active ? 'text-blue-700' : 'text-slate-800'
                            }`}
                          >
                            {opt.title}
                          </div>
                          <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                            {opt.desc}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* 2. FPS & Quality */}
                <section className="py-5 grid grid-cols-1 sm:grid-cols-2 gap-5">
                  <div>
                    <label className="block text-xs font-semibold text-slate-800 mb-2">
                      合成输出帧率 (FPS)
                    </label>
                    <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-lg">
                      {[
                        { value: 60, label: '60 FPS', sub: '丝滑推荐' },
                        { value: 30, label: '30 FPS', sub: '常规省空间' },
                      ].map((opt) => {
                        const active = Number(systemConfig.videoFps ?? 60) === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() =>
                              setSystemConfig((prev: any) => ({ ...prev, videoFps: opt.value }))
                            }
                            className={`px-3 py-2 rounded-md text-center transition-colors cursor-pointer ${
                              active
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            <div className="text-xs font-semibold font-mono tabular-nums">
                              {opt.label}
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5">{opt.sub}</div>
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-[11px] text-slate-400 mt-1.5">
                      60 帧可显著提升运镜缩放与分镜转场的流畅度。
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-800 mb-2">
                      清晰度与码率策略
                    </label>
                    <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-lg">
                      {[
                        { value: 'highSharpen', label: '高画质锐化', sub: 'CRF 17 · 抗压缩' },
                        { value: 'standard', label: '标准均衡', sub: '常规体积' },
                      ].map((opt) => {
                        const active =
                          (systemConfig.videoQualityMode || 'highSharpen') === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() =>
                              setSystemConfig((prev: any) => ({
                                ...prev,
                                videoQualityMode: opt.value,
                              }))
                            }
                            className={`px-3 py-2 rounded-md text-center transition-colors cursor-pointer ${
                              active
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            <div className="text-xs font-semibold whitespace-nowrap">{opt.label}</div>
                            <div className="text-[11px] text-slate-400 mt-0.5 whitespace-nowrap">
                              {opt.sub}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-[11px] text-slate-400 mt-1.5">
                      高画质模式提升码率与锐度，经小红书二压后仍保持清晰。
                    </p>
                  </div>
                </section>

                {/* 3. BGM Directory */}
                <section className="py-5 space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <div className="text-sm font-semibold text-slate-800">
                        背景音乐 (BGM) 素材目录
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">
                        将 <span className="font-mono">.mp3</span> 或{' '}
                        <span className="font-mono">.wav</span> 音频放入本地{' '}
                        <span className="font-mono">bgm</span> 文件夹即可在合成视频时选用。
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={isOpeningBgm}
                      onClick={handleOpenBgmFolder}
                      className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-800 hover:bg-slate-50 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <FolderOpen size={14} className="text-blue-600" />
                      {isOpeningBgm ? '正在打开...' : '一键打开 BGM 目录'}
                    </button>
                  </div>
                  {bgmFeedback && (
                    <p
                      className={`text-xs font-mono break-all ${
                        bgmFeedback.type === 'success' ? 'text-emerald-700' : 'text-red-600'
                      }`}
                    >
                      {bgmFeedback.text}
                    </p>
                  )}
                </section>

                {/* Built-in automated safeguards notice */}
                <div className="pt-4 text-xs text-slate-400 leading-relaxed">
                  已默认自动内置：<span className="text-slate-600">Rec.709 (BT.709) 防发灰色彩保护</span>
                  （确保手机端与小红书色彩一致）与{' '}
                  <span className="text-slate-600">服务端单通道防崩溃队列</span>，无需手动配置。
                </div>
              </div>
            )}

            {/* TAB 4: 小红书与 AI 文案 */}
            {activeTab === 'xhs_llm' && (
              <div className="divide-y divide-slate-100">
                <div className="pb-4">
                  <h3 className="text-base font-semibold text-slate-900">小红书与 AI 文案</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    配置用于自动生成小红书标题、正文与话题标签的 AI 大模型接口、提示词模板及默认主页链接。
                  </p>
                </div>

                {/* 1. LLM API Settings */}
                <section className="py-5 space-y-4">
                  <div>
                    <div className="text-sm font-semibold text-slate-800">AI 文案大模型接口</div>
                    <p className="text-xs text-slate-500 mt-0.5">
                      用于结合封面图与分镜描述生成小红书爆款文案；地址与模型留空将自动使用默认配置。
                    </p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">
                        API Base URL（接口地址）
                      </label>
                      <input
                        type="text"
                        className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                        value={systemConfig.openCodeApiUrl || ''}
                        onChange={(e) =>
                          setSystemConfig((prev: any) => ({
                            ...prev,
                            openCodeApiUrl: e.target.value,
                          }))
                        }
                        placeholder="默认: https://opencode.ai/zen/go/v1"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">
                        API Key（密钥）
                      </label>
                      <div className="relative">
                        <input
                          type={showApiKey ? 'text' : 'password'}
                          className="w-full pl-3 pr-9 py-2 text-sm font-mono border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                          value={systemConfig.openCodeApiKey || ''}
                          onChange={(e) =>
                            setSystemConfig((prev: any) => ({
                              ...prev,
                              openCodeApiKey: e.target.value,
                            }))
                          }
                          placeholder="sk-..."
                        />
                        <button
                          type="button"
                          onClick={() => setShowApiKey((v) => !v)}
                          aria-label={showApiKey ? '隐藏密钥' : '显示密钥'}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                        >
                          {showApiKey ? <EyeOff size={15} /> : <Eye size={15} />}
                        </button>
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1.5">
                        模型名称（Model Name）
                      </label>
                      <input
                        type="text"
                        className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                        value={systemConfig.openCodeModel || ''}
                        onChange={(e) =>
                          setSystemConfig((prev: any) => ({
                            ...prev,
                            openCodeModel: e.target.value,
                          }))
                        }
                        placeholder="默认: opencode-go/minimax-m3"
                      />
                    </div>
                  </div>
                </section>

                {/* 2. Xiaohongshu Copy Prompt */}
                <section className="py-5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-sm font-semibold text-slate-800">
                      小红书 AI 文案提示词模板
                    </label>
                    <span className="text-xs text-red-600">必填</span>
                  </div>
                  <textarea
                    rows={7}
                    className="w-full px-3 py-2.5 text-xs leading-relaxed border border-slate-200 rounded-lg bg-slate-50/50 text-slate-800 focus:outline-none focus:bg-white focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                    value={systemConfig.xhsPrompt || ''}
                    onChange={(e) =>
                      setSystemConfig((prev: any) => ({ ...prev, xhsPrompt: e.target.value }))
                    }
                    placeholder="输入生成小红书笔记文案的提示词模板..."
                  />
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    模板中使用{' '}
                    <code className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-800 font-mono">
                      {'{storyboardTexts}'}
                    </code>{' '}
                    作为分镜占位符，生成时会自动替换为实际视频分镜内容。
                  </p>
                </section>

                {/* 3. Fallback Homepage URL */}
                <section className="py-5 space-y-2">
                  <label className="block text-sm font-semibold text-slate-800">
                    默认小红书主页链接（全局兜底）
                  </label>
                  <input
                    type="text"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                    value={systemConfig.xhsHomepageUrl || ''}
                    onChange={(e) =>
                      setSystemConfig((prev: any) => ({
                        ...prev,
                        xhsHomepageUrl: e.target.value,
                      }))
                    }
                    placeholder="例如: https://www.xiaohongshu.com/user/profile/xxxxxxxxxxxx"
                  />
                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    每位用户可在右上角「个人设置」中绑定自己的小红书主页；此处仅作为未单独绑定时的全局默认跳转兜底。
                  </p>
                </section>
              </div>
            )}

            {/* TAB 5: 本机运行环境（自动探测） */}
            {activeTab === 'environment' && (
              <div className="divide-y divide-slate-100">
                <div className="pb-4 flex items-start justify-between gap-3">
                  <div>
                    <h3 className="text-base font-semibold text-slate-900">
                      本机运行环境（自动探测）
                    </h3>
                    <p className="text-xs text-slate-500 mt-1">
                      主控端已自动识别本机 Chrome 与工作目录，常规场景无需手动填写。
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={isLoadingEnv}
                    onClick={fetchEnvStatus}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <RefreshCw size={13} className={isLoadingEnv ? 'animate-spin' : ''} />
                    重新检测
                  </button>
                </div>

                {/* Live Environment Table */}
                <section className="py-4">
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg bg-slate-50/40">
                    {/* Chrome */}
                    <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-800">Chrome 浏览器程序</div>
                        <div
                          className="text-xs font-mono text-slate-500 truncate mt-0.5"
                          title={envStatus?.chrome.path || ''}
                        >
                          {isLoadingEnv
                            ? '检测中...'
                            : envStatus?.chrome.path || '未在默认目录找到 Chrome'}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 text-xs shrink-0">
                        {envStatus?.chrome.found ? (
                          <>
                            <CheckCircle2 size={14} className="text-emerald-600" />
                            <span className="font-medium text-emerald-700">
                              {envStatus.chrome.source === 'custom' ? '自定义路径' : '已自动识别'}
                            </span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle size={14} className="text-amber-600" />
                            <span className="font-medium text-amber-700">未检测到</span>
                          </>
                        )}
                      </div>
                    </div>

                    {/* UserDataDir */}
                    <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-800">
                          Gemini 浏览器数据隔离目录
                        </div>
                        <div
                          className="text-xs font-mono text-slate-500 truncate mt-0.5"
                          title={envStatus?.userDataDir.path || ''}
                        >
                          {isLoadingEnv ? '检测中...' : envStatus?.userDataDir.path || '—'}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 text-xs shrink-0">
                        <CheckCircle2 size={14} className="text-emerald-600" />
                        <span className="font-medium text-emerald-700">
                          {envStatus?.userDataDir.source === 'custom' ? '自定义路径' : '自动托管'}
                        </span>
                      </div>
                    </div>

                    {/* Downloads Dir */}
                    <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-800">浏览器默认下载目录</div>
                        <div
                          className="text-xs font-mono text-slate-500 truncate mt-0.5"
                          title={envStatus?.systemDownloadsDir.path || ''}
                        >
                          {isLoadingEnv ? '检测中...' : envStatus?.systemDownloadsDir.path || '—'}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 text-xs shrink-0">
                        {envStatus?.systemDownloadsDir.exists ? (
                          <>
                            <CheckCircle2 size={14} className="text-emerald-600" />
                            <span className="font-medium text-emerald-700">
                              {envStatus.systemDownloadsDir.source === 'custom'
                                ? '自定义路径'
                                : '已自动识别'}
                            </span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle size={14} className="text-amber-600" />
                            <span className="font-medium text-amber-700">目录不存在</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                </section>

                {/* Manual Override Accordion */}
                <section className="py-5 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setShowEnvOverrides((v) => !v)}
                      className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-800 hover:text-blue-600 transition-colors cursor-pointer"
                    >
                      {showEnvOverrides ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                      自定义覆盖路径（仅非标准安装环境使用）
                    </button>
                    {hasEnvManualOverrides && (
                      <button
                        type="button"
                        onClick={handleClearEnvOverrides}
                        className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-blue-600 cursor-pointer whitespace-nowrap"
                      >
                        <RotateCcw size={12} /> 恢复全自动探测
                      </button>
                    )}
                  </div>

                  {showEnvOverrides && (
                    <div className="space-y-4 pt-1">
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          Chrome 可执行文件路径（留空则自动探测）
                        </label>
                        <input
                          type="text"
                          className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                          value={systemConfig.chromePath || ''}
                          onChange={(e) =>
                            setSystemConfig((prev: any) => ({
                              ...prev,
                              chromePath: e.target.value,
                            }))
                          }
                          placeholder="留空自动识别，例如: C:\Program Files\Google\Chrome\Application\chrome.exe"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          Gemini 浏览器用户数据目录（留空则自动分配）
                        </label>
                        <input
                          type="text"
                          className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                          value={systemConfig.userDataDir || ''}
                          onChange={(e) =>
                            setSystemConfig((prev: any) => ({
                              ...prev,
                              userDataDir: e.target.value,
                            }))
                          }
                          placeholder="例如: C:\ChromeDebug（勿与日常浏览器共用）"
                        />
                        <p className="text-[11px] text-slate-400 mt-1">
                          仅作用于 Gemini 生图端口（9222）；Google Flow 端口（9223）已自动隔离至 data/flow-chrome。
                        </p>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          浏览器默认下载目录（留空则自动读取系统 Downloads）
                        </label>
                        <input
                          type="text"
                          className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                          value={systemConfig.systemDownloadsDir || ''}
                          onChange={(e) =>
                            setSystemConfig((prev: any) => ({
                              ...prev,
                              systemDownloadsDir: e.target.value,
                            }))
                          }
                          placeholder="留空自动读取系统默认下载目录"
                        />
                      </div>
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="px-6 py-3.5 border-t border-slate-200 bg-slate-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
          <div className="text-xs min-w-0">
            {feedback ? (
              <span
                className={
                  feedback.type === 'error'
                    ? 'text-red-600 font-medium'
                    : feedback.type === 'success'
                    ? 'text-emerald-700 font-medium'
                    : 'text-blue-700'
                }
              >
                {feedback.text}
              </span>
            ) : (
              <span className="text-slate-400">
                保存后自动生效并同步至所有在线虚拟机节点
              </span>
            )}
          </div>
          <div className="flex items-center justify-end gap-2.5 shrink-0">
            <button
              type="button"
              disabled={isSavingConfig}
              onClick={onClose}
              className="px-4 py-2 rounded-lg text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              取消
            </button>
            <button
              type="button"
              disabled={isSavingConfig}
              onClick={handleSaveClick}
              className="px-5 py-2 rounded-lg text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
            >
              {isSavingConfig ? '保存中...' : '保存设置'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
