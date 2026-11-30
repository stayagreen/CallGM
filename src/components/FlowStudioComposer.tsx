import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  BookMarked,
  Camera,
  ChevronDown,
  ChevronUp,
  Film,
  History,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Loader2,
  Mic,
  MicOff,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import {
  FLOW_DOWNLOAD_RESOLUTIONS,
  FLOW_IMAGE_ASPECT_RATIOS,
  FLOW_IMAGE_DOWNLOAD_RESOLUTIONS,
  FLOW_IMAGE_OUTPUT_COUNTS,
  FLOW_IMAGE_THINKING_LABELS,
  FLOW_IMAGE_THINKING_LEVELS,
  getFlowDownloadResolution,
  getFlowImageAspectRatio,
  getFlowImageDownloadResolution,
  getFlowImageThinkingLevel,
  normalizeFlowImageOutputCount,
  type FlowDownloadResolution,
  type FlowImageAspectRatio,
  type FlowImageDownloadResolution,
  type FlowImageThinkingLevel,
  type FlowMediaType,
} from '../lib/flowVideoDownload';
import type { PromptTemplate } from '../types/promptLibrary';

export interface ComposerTaskItem {
  id: string;
  prompt: string;
  images: string[];
  count: number;
  download: boolean;
  executor?: 'js' | 'cdp';
  mediaType?: FlowMediaType;
  aspectRatio?: FlowImageAspectRatio;
  resolution?: '360p' | '720p';
  downloadResolution?: FlowDownloadResolution;
  duration?: number;
  thinkingLevel?: FlowImageThinkingLevel;
  imageDownloadResolution?: FlowImageDownloadResolution;
}

export interface PoolSummaryLite {
  onlineNodes: number;
  healthyNodes: number;
  busyNodes: number;
  alertNodes: number;
  totalNodes: number;
  activeSlots: number;
  totalSlots: number;
  freeSlots: number;
  poolGroups: string[];
  userPoolGroup: string;
}

interface FlowStudioComposerProps {
  mode: 'image' | 'ai_video';
  tasks: ComposerTaskItem[];
  activeTaskId: string;
  onSelectTask: (id: string) => void;
  onAddTask: () => void;
  onRemoveTask: (e: React.MouseEvent, id: string) => void;
  onUpdateTask: (updates: Partial<ComposerTaskItem>) => void;
  onExecute: () => void;
  isExecuting?: boolean;

  // Media / Prompt / Voice hooks
  isMobile: boolean;
  onPaste: (e: React.ClipboardEvent) => void;
  onPasteFromClipboard: () => void;
  onTriggerFileUpload: () => void;
  onTriggerCameraUpload: () => void;
  onOpenGalleryPicker: () => void;
  onViewImage: (url: string) => void;

  templates: PromptTemplate[];
  onOpenPromptPicker: () => void;
  onOpenPromptLibrary: () => void;

  isRecording: boolean;
  onStartRecording: () => void;
  onStopRecording: () => void;

  // Dispatch / Execution target state
  isAdmin: boolean;
  localClientStatus: 'checking' | 'connected' | 'offline';
  localClientName?: string;
  hasBoundFallback: boolean;
  onRetryLocalClient: () => void;

  // Image target
  imageExecutionTarget?: 'local' | 'server';
  onChangeImageExecutionTarget?: (target: 'local' | 'server') => void;

  // AI Video target
  aiVideoExecutionTarget?: 'pool' | 'local' | 'server';
  onChangeAiVideoExecutionTarget?: (target: 'pool' | 'local' | 'server') => void;
  aiVideoPoolGroup?: string;
  onChangeAiVideoPoolGroup?: (group: string) => void;
  aiVideoConcurrency?: number;
  onChangeAiVideoConcurrency?: (num: number) => void;
  poolSummary?: PoolSummaryLite | null;
  onOpenPoolMonitor?: () => void;

  // External focus/expand trigger (e.g. when user clicks "Reuse / 同款再做" on a record card)
  expandTriggerToken?: number;
  composerError?: string | null;
  onDismissError?: () => void;
}

const DURATION_OPTIONS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

export const FlowStudioComposer: React.FC<FlowStudioComposerProps> = ({
  mode,
  tasks,
  activeTaskId,
  onSelectTask,
  onAddTask,
  onRemoveTask,
  onUpdateTask,
  onExecute,
  isExecuting = false,
  isMobile,
  onPaste,
  onPasteFromClipboard,
  onTriggerFileUpload,
  onTriggerCameraUpload,
  onOpenGalleryPicker,
  onViewImage,
  templates,
  onOpenPromptPicker,
  onOpenPromptLibrary,
  isRecording,
  onStartRecording,
  onStopRecording,
  isAdmin,
  localClientStatus,
  localClientName,
  hasBoundFallback,
  onRetryLocalClient,
  imageExecutionTarget = 'local',
  onChangeImageExecutionTarget,
  aiVideoExecutionTarget = 'pool',
  onChangeAiVideoExecutionTarget,
  aiVideoPoolGroup = 'default',
  onChangeAiVideoPoolGroup,
  aiVideoConcurrency = 2,
  onChangeAiVideoConcurrency,
  poolSummary,
  onOpenPoolMonitor,
  expandTriggerToken = 0,
  composerError,
  onDismissError,
}) => {
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [openPopover, setOpenPopover] = useState<'upload' | 'dispatch' | 'templates' | null>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const activeTask = tasks.find((t) => t.id === activeTaskId) || tasks[0];
  const validTasksCount = tasks.filter((t) => t.prompt.trim().length > 0).length;
  const isAiVideo = mode === 'ai_video';
  const isFlowImage = isAiVideo && activeTask?.mediaType === 'image';
  const effectiveAiTarget: 'pool' | 'local' | 'server' =
    aiVideoExecutionTarget === 'server' && isAdmin
      ? 'server'
      : aiVideoExecutionTarget === 'local'
        ? 'local'
        : 'pool';

  const handleSwitchFlowMediaType = (nextMediaType: FlowMediaType) => {
    if (!isAiVideo) return;
    if (nextMediaType === 'image') {
      onUpdateTask({
        mediaType: 'image',
        aspectRatio: getFlowImageAspectRatio(activeTask?.aspectRatio),
        thinkingLevel: getFlowImageThinkingLevel(activeTask?.thinkingLevel),
        imageDownloadResolution: getFlowImageDownloadResolution(activeTask?.imageDownloadResolution),
        count: normalizeFlowImageOutputCount(activeTask?.count),
      });
    } else {
      const videoRatio: '16:9' | '9:16' = activeTask?.aspectRatio === '16:9' ? '16:9' : '9:16';
      onUpdateTask({
        mediaType: 'video',
        aspectRatio: videoRatio,
        resolution: activeTask?.resolution === '360p' ? '360p' : '720p',
        downloadResolution: getFlowDownloadResolution(activeTask?.downloadResolution),
        duration: Math.max(3, Math.min(15, Number(activeTask?.duration) || 5)),
      });
    }
  };

  const [countDraft, setCountDraft] = useState<string>(String(activeTask?.count || 1));

  useEffect(() => {
    setCountDraft(String(activeTask?.count || 1));
  }, [activeTask?.id, activeTask?.count]);

  const handleCountDraftChange = (raw: string) => {
    if (raw === '') {
      setCountDraft('');
      return;
    }
    const digitsOnly = raw.replace(/[^\d]/g, '');
    if (digitsOnly === '') {
      setCountDraft('');
      return;
    }
    const parsed = Math.max(1, Math.min(20, parseInt(digitsOnly, 10)));
    setCountDraft(String(parsed));
    onUpdateTask({ count: parsed });
  };

  const handleCountDraftBlur = () => {
    const parsed = parseInt(countDraft, 10);
    const normalized = Number.isFinite(parsed) ? Math.max(1, Math.min(20, parsed)) : 1;
    setCountDraft(String(normalized));
    if (normalized !== (activeTask?.count || 1)) {
      onUpdateTask({ count: normalized });
    }
  };

  // Ensure hold-to-record ends cleanly when pointer is released anywhere on window
  useEffect(() => {
    if (!isRecording) return;
    const stop = () => onStopRecording();
    window.addEventListener('mouseup', stop);
    window.addEventListener('touchend', stop);
    window.addEventListener('touchcancel', stop);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('touchend', stop);
      window.removeEventListener('touchcancel', stop);
      window.removeEventListener('blur', stop);
    };
  }, [isRecording, onStopRecording]);

  // Auto-expand & focus prompt input when external reuse/import happens
  useEffect(() => {
    if (expandTriggerToken > 0) {
      setIsCollapsed(false);
      setOpenPopover(null);
      window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 60);
    }
  }, [expandTriggerToken]);

  // Close popovers on outside click or ESC
  useEffect(() => {
    if (!openPopover) return;
    const handleOutside = (e: MouseEvent) => {
      if (dockRef.current && !dockRef.current.contains(e.target as Node)) {
        setOpenPopover(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenPopover(null);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [openPopover]);

  // Compute live compact dispatch status summary for the bottom status strip
  const renderDispatchSummary = () => {
    if (isAiVideo) {
      if (effectiveAiTarget === 'pool') {
        if (!poolSummary) {
          return <span className="text-slate-400">号池自动调度 · 同步中...</span>;
        }
        return (
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <span className="font-medium text-slate-700">号池自动调度</span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span
              className={
                poolSummary.healthyNodes > 0
                  ? 'text-emerald-700 font-medium'
                  : poolSummary.totalNodes > 0
                    ? 'text-amber-700 font-medium'
                    : 'text-slate-500'
              }
            >
              在线 {poolSummary.healthyNodes}/{poolSummary.totalNodes}
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-600">
              空闲槽位 <strong className="text-slate-900">{poolSummary.freeSlots}</strong>/{poolSummary.totalSlots}
            </span>
            {poolSummary.alertNodes > 0 && (
              <>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="text-rose-600 font-medium">{poolSummary.alertNodes} 告警</span>
              </>
            )}
          </span>
        );
      }

      if (effectiveAiTarget === 'server') {
        return (
          <span className="text-indigo-700 font-medium tabular-nums">
            服务器执行 · {aiVideoConcurrency} 并发
          </span>
        );
      }

      return (
        <span className="inline-flex items-center gap-1.5 tabular-nums">
          <span className="font-medium text-slate-700">本机执行 · {aiVideoConcurrency} 并发</span>
          <span aria-hidden="true" className="text-slate-300">·</span>
          {localClientStatus === 'connected' ? (
            <span className="text-emerald-700 font-medium" title={localClientName || ''}>
              本机已连接
            </span>
          ) : localClientStatus === 'checking' ? (
            <span className="text-slate-400">连接检测中...</span>
          ) : hasBoundFallback ? (
            <span className="text-blue-700 font-medium">已绑定客户端</span>
          ) : (
            <span className="text-amber-700 font-medium">未检测到本机客户端</span>
          )}
        </span>
      );
    }

    // Image mode summary
    const effectiveImgTarget: 'local' | 'server' =
      isAdmin && imageExecutionTarget === 'server' ? 'server' : 'local';
    if (effectiveImgTarget === 'server') {
      return <span className="text-indigo-700 font-medium">服务器生图 · 自动排队</span>;
    }
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className="font-medium text-slate-700">本机生图</span>
        <span aria-hidden="true" className="text-slate-300">·</span>
        {localClientStatus === 'connected' ? (
          <span className="text-emerald-700 font-medium" title={localClientName || ''}>
            本机已连接
          </span>
        ) : localClientStatus === 'checking' ? (
          <span className="text-slate-400">连接检测中...</span>
        ) : hasBoundFallback ? (
          <span className="text-blue-700 font-medium">已绑定客户端</span>
        ) : (
          <span className="text-amber-700 font-medium">未检测到本机客户端</span>
        )}
      </span>
    );
  };

  // Collapsed Mini-Dock (maximizes gallery viewport when browsing history)
  if (isCollapsed) {
    return (
      <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 w-[min(680px,calc(100vw-24px))]">
        <div className="bg-white/95 backdrop-blur-md border border-slate-200/90 shadow-xl shadow-slate-900/10 rounded-2xl px-3.5 py-2.5 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => {
              setIsCollapsed(false);
              window.setTimeout(() => textareaRef.current?.focus(), 60);
            }}
            className="flex-1 min-w-0 flex items-center gap-2.5 text-left cursor-pointer group"
          >
            <span
              className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                isAiVideo ? 'bg-indigo-50 text-indigo-600' : 'bg-blue-50 text-blue-600'
              }`}
            >
              {isAiVideo ? <Sparkles size={16} /> : <ImageIcon size={16} />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-sm text-slate-700 group-hover:text-slate-900 truncate">
                {activeTask?.prompt?.trim()
                  ? activeTask.prompt.trim()
                  : isFlowImage
                    ? '输入 Flow 生图提示词，开始创作...'
                    : isAiVideo
                      ? '输入 Flow 视频提示词，开始创作...'
                      : '输入 AI 生图提示词，开始创作...'}
              </div>
              <div className="text-[11px] text-slate-400 flex items-center gap-2 tabular-nums">
                {activeTask && activeTask.images.length > 0 && (
                  <span>已选 {activeTask.images.length} 张参考图</span>
                )}
                {tasks.length > 1 && <span>批量队列 {tasks.length} 条</span>}
                {(!activeTask || (activeTask.images.length === 0 && tasks.length <= 1)) && (
                  <span>点击展开悬浮创作栏</span>
                )}
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setIsCollapsed(false);
              window.setTimeout(() => textareaRef.current?.focus(), 60);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 transition cursor-pointer whitespace-nowrap shrink-0"
          >
            <ChevronUp size={14} />
            展开创作
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={dockRef}
      className="fixed bottom-3.5 left-1/2 -translate-x-1/2 z-40 w-[min(920px,calc(100vw-20px))]"
    >
      {/* Upward Popovers (anchored cleanly above the dock) */}
      {openPopover === 'upload' && (
        <div className="absolute bottom-full left-3 mb-2 w-56 bg-white rounded-xl shadow-2xl border border-slate-200 overflow-hidden py-1 z-50">
          {!isMobile ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setOpenPopover(null);
                  onPasteFromClipboard();
                }}
                className="w-full text-left px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:text-blue-600 transition flex items-center gap-2.5 cursor-pointer"
              >
                <History size={15} className="text-slate-400" />
                粘贴剪贴板图片 (Ctrl+V)
              </button>
              <button
                type="button"
                onClick={() => {
                  setOpenPopover(null);
                  onTriggerFileUpload();
                }}
                className="w-full text-left px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:text-blue-600 transition flex items-center gap-2.5 cursor-pointer"
              >
                <Upload size={15} className="text-slate-400" />
                电脑上传图片（可多选）
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  setOpenPopover(null);
                  onTriggerCameraUpload();
                }}
                className="w-full text-left px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:text-blue-600 transition flex items-center gap-2.5 cursor-pointer"
              >
                <Camera size={15} className="text-slate-400" />
                拍照上传
              </button>
              <button
                type="button"
                onClick={() => {
                  setOpenPopover(null);
                  onTriggerFileUpload();
                }}
                className="w-full text-left px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:text-blue-600 transition flex items-center gap-2.5 cursor-pointer"
              >
                <ImageIcon size={15} className="text-slate-400" />
                相册上传（可多选）
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setOpenPopover(null);
              onOpenGalleryPicker();
            }}
            className="w-full text-left px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:text-blue-600 transition border-t border-slate-100 flex items-center gap-2.5 cursor-pointer"
          >
            <LayoutGrid size={15} className="text-slate-400" />
            从本地图库选择（可多选）
          </button>
        </div>
      )}

      {openPopover === 'templates' && (
        <div className="absolute bottom-full left-24 mb-2 w-72 bg-white rounded-xl shadow-2xl border border-slate-200 overflow-hidden z-50">
          <div className="px-3.5 py-2.5 border-b border-slate-100 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-800">快速选用提示词</span>
            <button
              type="button"
              onClick={() => {
                setOpenPopover(null);
                onOpenPromptLibrary();
              }}
              className="text-[11px] font-medium text-amber-700 hover:text-amber-800 inline-flex items-center gap-1 cursor-pointer"
            >
              <BookMarked size={12} /> 管理词库
            </button>
          </div>
          <div className="max-h-60 overflow-y-auto py-1">
            {templates.length === 0 ? (
              <div className="px-3.5 py-5 text-center text-xs text-slate-400">
                暂无提示词模板
              </div>
            ) : (
              templates.map((tpl) => {
                const refImageUrls = (tpl.media || [])
                  .filter((m) => m.kind === 'image' && m.role === 'reference' && m.url)
                  .map((m) => m.url);
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => {
                      const nextImages =
                        refImageUrls.length > 0
                          ? Array.from(new Set([...(activeTask?.images || []), ...refImageUrls])).slice(0, 10)
                          : undefined;
                      onUpdateTask({
                        prompt: tpl.prompt,
                        ...(nextImages ? { images: nextImages } : {}),
                      });
                      setOpenPopover(null);
                      textareaRef.current?.focus();
                    }}
                    className="w-full text-left px-3.5 py-2 hover:bg-slate-50 transition cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-800 truncate">{tpl.name}</span>
                      <span className="text-[10px] text-slate-400 shrink-0 tabular-nums">
                        {refImageUrls.length > 0 ? `含 ${refImageUrls.length} 图 · ` : ''}
                        {tpl.isSystem ? '系统' : '我的'}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 truncate mt-0.5">{tpl.prompt}</p>
                  </button>
                );
              })
            )}
          </div>
          <div className="p-2 border-t border-slate-100 bg-slate-50/70">
            <button
              type="button"
              onClick={() => {
                setOpenPopover(null);
                onOpenPromptPicker();
              }}
              className="w-full py-1.5 rounded-lg text-xs font-semibold text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 transition cursor-pointer flex items-center justify-center gap-1.5"
            >
              <LayoutGrid size={13} /> 打开带缩略图选词弹窗 ({templates.length})
            </button>
          </div>
        </div>
      )}

      {openPopover === 'dispatch' && (
        <div className="absolute bottom-full right-3 mb-2 w-[min(420px,calc(100vw-32px))] bg-white rounded-2xl shadow-2xl border border-slate-200 p-4 space-y-3.5 z-50">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-900">
              {isAiVideo ? '高级参数与调度策略' : '生图模式与执行位置'}
            </span>
            <button
              type="button"
              onClick={() => setOpenPopover(null)}
              className="p-1 text-slate-400 hover:text-slate-700 rounded-md cursor-pointer"
              aria-label="关闭参数面板"
            >
              <X size={14} />
            </button>
          </div>

          {isAiVideo ? (
            <>
              {/* Download Resolution (Image 1K/2K/4K vs Video 270p/720p/1080p/4K) */}
              {isFlowImage ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-slate-600 font-medium">图片下载清晰度</span>
                  <div className="inline-flex p-0.5 bg-slate-100 rounded-lg gap-0.5">
                    {FLOW_IMAGE_DOWNLOAD_RESOLUTIONS.map((opt) => {
                      const active = getFlowImageDownloadResolution(activeTask?.imageDownloadResolution) === opt;
                      return (
                        <button
                          key={opt}
                          type="button"
                          onClick={() => onUpdateTask({ imageDownloadResolution: opt })}
                          className={`px-2.5 py-1 text-xs font-semibold rounded-md transition cursor-pointer tabular-nums ${
                            active
                              ? 'bg-white text-slate-900 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {opt}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-slate-600 font-medium">下载清晰度</span>
                  <select
                    value={getFlowDownloadResolution(activeTask?.downloadResolution)}
                    onChange={(e) =>
                      onUpdateTask({ downloadResolution: getFlowDownloadResolution(e.target.value) })
                    }
                    className="px-2.5 py-1.5 text-xs font-semibold text-slate-800 bg-slate-50 border border-slate-200 rounded-lg outline-none focus:border-blue-500"
                  >
                    {FLOW_DOWNLOAD_RESOLUTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt === '270p' ? '270p（无声）' : opt}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Execution Target */}
              <div className="space-y-1.5">
                <span className="block text-xs text-slate-600 font-medium">调度方式</span>
                <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-lg">
                  {(
                    [
                      { id: 'pool', label: '号池自动调度', show: true },
                      { id: 'local', label: '本机执行', show: true },
                      { id: 'server', label: '服务器执行', show: isAdmin },
                    ] as const
                  )
                    .filter((i) => i.show)
                    .map((opt) => {
                      const active = effectiveAiTarget === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onChangeAiVideoExecutionTarget?.(opt.id)}
                          className={`px-2 py-1.5 text-xs font-semibold rounded-md transition cursor-pointer whitespace-nowrap ${
                            active
                              ? 'bg-white text-slate-900 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                </div>
              </div>

              {/* Pool Group (when pool & admin) */}
              {effectiveAiTarget === 'pool' &&
                isAdmin &&
                poolSummary &&
                poolSummary.poolGroups.length > 0 && (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs text-slate-600 font-medium">号池分组</span>
                    <select
                      value={aiVideoPoolGroup}
                      onChange={(e) => onChangeAiVideoPoolGroup?.(e.target.value)}
                      className="px-2.5 py-1.5 text-xs font-semibold text-slate-800 bg-slate-50 border border-slate-200 rounded-lg outline-none"
                    >
                      <option value="all">全部号池</option>
                      {poolSummary.poolGroups.map((g) => (
                        <option key={g} value={g}>
                          {g === 'default' ? 'default（公共池）' : g}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

              {/* Local/Server Concurrency */}
              {effectiveAiTarget !== 'pool' && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-slate-600 font-medium">同项目并发</span>
                  <div className="inline-flex p-0.5 bg-slate-100 rounded-lg gap-0.5">
                    {[1, 2, 3].map((num) => (
                      <button
                        key={num}
                        type="button"
                        onClick={() => onChangeAiVideoConcurrency?.(num)}
                        className={`px-2.5 py-1 text-xs font-semibold rounded-md transition cursor-pointer tabular-nums ${
                          aiVideoConcurrency === num
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {num === 1 ? '1 串行' : `${num} 并发`}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Bottom Quick Links inside Popover */}
              <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-xs">
                <div className="text-slate-500">{renderDispatchSummary()}</div>
                {effectiveAiTarget === 'pool' && isAdmin && onOpenPoolMonitor && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpenPopover(null);
                      onOpenPoolMonitor();
                    }}
                    className="text-blue-600 hover:text-blue-700 font-medium underline underline-offset-2 cursor-pointer whitespace-nowrap"
                  >
                    号池监控
                  </button>
                )}
                {effectiveAiTarget === 'local' && localClientStatus !== 'connected' && (
                  <button
                    type="button"
                    onClick={onRetryLocalClient}
                    className="text-blue-600 hover:text-blue-700 font-medium underline underline-offset-2 cursor-pointer whitespace-nowrap"
                  >
                    重新检测
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              {/* Image Executor Mode */}
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-slate-600 font-medium">生图驱动模式</span>
                <select
                  value={activeTask?.executor || 'js'}
                  onChange={(e) => onUpdateTask({ executor: e.target.value as 'js' | 'cdp' })}
                  className="px-2.5 py-1.5 text-xs font-semibold text-slate-800 bg-slate-50 border border-slate-200 rounded-lg outline-none"
                >
                  <option value="js">JS 模式（推荐）</option>
                  <option value="cdp">CDP 模式</option>
                </select>
              </div>

              {/* Image Execution Target */}
              {isAdmin && (
                <div className="space-y-1.5">
                  <span className="block text-xs text-slate-600 font-medium">执行位置</span>
                  <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg">
                    {(
                      [
                        { id: 'local', label: '本机生图' },
                        { id: 'server', label: '服务器生图' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangeImageExecutionTarget?.(opt.id)}
                        className={`px-2.5 py-1.5 text-xs font-semibold rounded-md transition cursor-pointer ${
                          imageExecutionTarget === opt.id
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-xs">
                <div className="text-slate-500">{renderDispatchSummary()}</div>
                {(!isAdmin || imageExecutionTarget === 'local') &&
                  localClientStatus !== 'connected' && (
                    <button
                      type="button"
                      onClick={onRetryLocalClient}
                      className="text-blue-600 hover:text-blue-700 font-medium underline underline-offset-2 cursor-pointer whitespace-nowrap"
                    >
                      重新检测
                    </button>
                  )}
              </div>
            </>
          )}
        </div>
      )}

      {/* Main Floating Composer Card */}
      <div className="bg-white/95 backdrop-blur-md border border-slate-200/95 shadow-2xl shadow-slate-900/12 rounded-2xl overflow-hidden">
        {/* Inline Error Toast Strip (non-blocking) */}
        {composerError && (
          <div className="px-4 py-2 bg-rose-50 border-b border-rose-200/80 flex items-center justify-between gap-2 text-xs text-rose-700">
            <span className="font-medium">{composerError}</span>
            {onDismissError && (
              <button
                type="button"
                onClick={onDismissError}
                className="text-rose-500 hover:text-rose-700 p-0.5 cursor-pointer"
                aria-label="关闭提示"
              >
                <X size={13} />
              </button>
            )}
          </div>
        )}

        {/* Batch Queue Strip (only shown when user has 2+ queued draft tasks) */}
        {tasks.length > 1 && (
          <div className="px-3.5 py-2 bg-slate-50/90 border-b border-slate-200/80 flex items-center gap-1.5 overflow-x-auto">
            <span className="text-[11px] font-medium text-slate-400 mr-1 whitespace-nowrap shrink-0">
              批量队列
            </span>
            {tasks.map((t, idx) => {
              const isSelected = activeTask?.id === t.id;
              const hasContent = t.prompt.trim().length > 0;
              return (
                <div
                  key={t.id}
                  onClick={() => onSelectTask(t.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition cursor-pointer whitespace-nowrap shrink-0 ${
                    isSelected
                      ? 'bg-slate-900 text-white'
                      : 'bg-white text-slate-600 border border-slate-200 hover:text-slate-900'
                  }`}
                >
                  <span className="tabular-nums">
                    #{idx + 1}
                    {isAiVideo ? (t.mediaType === 'image' ? ' 图' : ' 视') : ''}
                    {hasContent ? ` · ${t.prompt.trim().slice(0, 8)}` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => onRemoveTask(e, t.id)}
                    className={`p-0.5 rounded transition cursor-pointer ${
                      isSelected ? 'hover:bg-white/20 text-white/80' : 'hover:bg-slate-100 text-slate-400'
                    }`}
                    title="移除此条"
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              onClick={onAddTask}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium text-blue-600 hover:bg-blue-50 transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <Plus size={13} /> 再加一条
            </button>
          </div>
        )}

        {/* Reference Images Strip (only shown when images are attached) */}
        {activeTask && activeTask.images.length > 0 && (
          <div className="px-4 pt-3 pb-1 flex items-center gap-2 overflow-x-auto">
            {activeTask.images.map((img, i) => (
              <div key={`${i}_${img.slice(-12)}`} className="relative group shrink-0">
                <img
                  src={img}
                  alt={`参考图 ${i + 1}`}
                  referrerPolicy="no-referrer"
                  onClick={() => onViewImage(img)}
                  className="h-12 w-12 object-cover rounded-lg border border-slate-200 cursor-pointer hover:opacity-90 transition"
                />
                <button
                  type="button"
                  onClick={() =>
                    onUpdateTask({
                      images: activeTask.images.filter((_, index) => index !== i),
                    })
                  }
                  className="absolute -top-1.5 -right-1.5 bg-slate-900/90 hover:bg-rose-600 text-white rounded-full p-0.5 transition shadow-xs cursor-pointer"
                  title="移除参考图"
                >
                  <X size={10} />
                </button>
              </div>
            ))}
            <span className="text-[11px] text-slate-400 tabular-nums whitespace-nowrap pl-1">
              {activeTask.images.length}/10 张参考图
            </span>
          </div>
        )}

        {/* Prompt Input Area */}
        <div className="relative px-4 pt-3 pb-2">
          <textarea
            ref={textareaRef}
            rows={2}
            value={activeTask?.prompt || ''}
            onChange={(e) => onUpdateTask({ prompt: e.target.value })}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                if (!isExecuting && validTasksCount > 0) {
                  onExecute();
                }
              }
            }}
            placeholder={
              isFlowImage
                ? '描述画面内容、构图与光影风格...（支持 Ctrl+V 直接粘贴参考图 · Ctrl+Enter 立即生成）'
                : isAiVideo
                  ? '描述画面、镜头运动与动作细节...（支持 Ctrl+V 直接粘贴参考图 · Ctrl+Enter 立即生成）'
                  : '输入生图提示词...（支持 Ctrl+V 直接粘贴参考图 · Ctrl+Enter 立即生成）'
            }
            className="w-full pr-10 text-sm text-slate-900 placeholder:text-slate-400 bg-transparent resize-none outline-none leading-relaxed max-h-32 overflow-y-auto"
          />

          {/* Top-right Collapse Dock Button */}
          <button
            type="button"
            onClick={() => {
              setOpenPopover(null);
              setIsCollapsed(true);
            }}
            title="收起创作栏，全屏浏览记录"
            aria-label="收起创作栏"
            className="absolute top-2.5 right-3 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition cursor-pointer"
          >
            <ChevronDown size={16} />
          </button>
        </div>

        {/* Bottom Inline Control Toolbar */}
        <div className="px-3.5 py-2.5 border-t border-slate-100 bg-slate-50/50 flex flex-wrap items-center justify-between gap-2">
          {/* Left: Reference Image + Prompt Library + Mic + Batch Add */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setOpenPopover((v) => (v === 'upload' ? null : 'upload'))}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition cursor-pointer whitespace-nowrap ${
                openPopover === 'upload'
                  ? 'bg-blue-50 text-blue-700 border-blue-200'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50 hover:text-slate-900'
              }`}
              title="上传、粘贴或从本地图库选择参考图"
            >
              <Upload size={13} />
              <span>参考图</span>
              {activeTask && activeTask.images.length > 0 && (
                <span className="tabular-nums text-blue-600 font-semibold">
                  {activeTask.images.length}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={onOpenPromptPicker}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white text-slate-700 border border-slate-200 hover:bg-amber-50 hover:text-amber-800 hover:border-amber-200 transition cursor-pointer whitespace-nowrap"
              title="带示例缩略图选择提示词模板"
            >
              <LayoutGrid size={13} className="text-amber-600" />
              <span>按图选词</span>
              {templates.length > 0 && (
                <span className="tabular-nums text-slate-400">{templates.length}</span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setOpenPopover((v) => (v === 'templates' ? null : 'templates'))}
              className={`hidden sm:inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium border transition cursor-pointer whitespace-nowrap ${
                openPopover === 'templates'
                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900'
              }`}
              title="快速下拉选用提示词模板"
            >
              <BookMarked size={13} />
              <span>词库</span>
            </button>

            <button
              type="button"
              onMouseDown={onStartRecording}
              onMouseUp={onStopRecording}
              onTouchStart={onStartRecording}
              onTouchEnd={onStopRecording}
              onTouchCancel={onStopRecording}
              onContextMenu={(e) => e.preventDefault()}
              className={`p-1.5 rounded-lg border transition select-none touch-none cursor-pointer ${
                isRecording
                  ? 'bg-rose-600 text-white border-rose-600'
                  : 'bg-white text-slate-500 border-slate-200 hover:text-blue-600 hover:bg-slate-50'
              }`}
              title="按住说话输入提示词（松开即停止）"
              aria-label="按住语音输入"
            >
              {isRecording ? <Mic size={14} /> : <MicOff size={14} />}
            </button>

            <button
              type="button"
              onClick={onAddTask}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white text-slate-600 border border-slate-200 hover:bg-slate-50 hover:text-slate-900 transition cursor-pointer whitespace-nowrap"
              title="添加一条新任务进入批量提交队列"
            >
              <Layers size={13} />
              <span>{tasks.length > 1 ? `批量 (${tasks.length})` : '+ 批量'}</span>
            </button>
          </div>

          {/* Right: Flow Mode Toggle + Inline Parameters + Dispatch Popover + Submit CTA */}
          <div className="flex flex-wrap items-center gap-1.5 ml-auto">
            {isAiVideo ? (
              <>
                {/* Minimal Flow 图片 / 视频 Segmented Switch */}
                <div className="inline-flex items-center p-0.5 bg-slate-200/80 rounded-lg" role="group" aria-label="Flow 创作模式">
                  <button
                    type="button"
                    onClick={() => handleSwitchFlowMediaType('image')}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                      isFlowImage
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <ImageIcon size={12} />
                    <span>图片</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSwitchFlowMediaType('video')}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                      !isFlowImage
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Film size={12} />
                    <span>视频</span>
                  </button>
                </div>

                {isFlowImage ? (
                  <>
                    {/* 5 Aspect Ratios (16:9 / 4:3 / 1:1 / 3:4 / 9:16) */}
                    <select
                      aria-label="生图画幅比例"
                      value={getFlowImageAspectRatio(activeTask?.aspectRatio)}
                      onChange={(e) =>
                        onUpdateTask({ aspectRatio: getFlowImageAspectRatio(e.target.value) })
                      }
                      className="px-2 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg outline-none focus:border-blue-400 cursor-pointer tabular-nums"
                    >
                      {FLOW_IMAGE_ASPECT_RATIOS.map((ratio) => (
                        <option key={ratio} value={ratio}>
                          {ratio}
                        </option>
                      ))}
                    </select>

                    {/* Thinking Level (低 / 中 / 高) */}
                    <div
                      className="inline-flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded-lg"
                      title="思考等级（低 / 中 / 高）"
                    >
                      {FLOW_IMAGE_THINKING_LEVELS.map((lvl) => {
                        const active = getFlowImageThinkingLevel(activeTask?.thinkingLevel) === lvl;
                        return (
                          <button
                            key={lvl}
                            type="button"
                            onClick={() => onUpdateTask({ thinkingLevel: lvl })}
                            className={`px-2 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                              active
                                ? 'bg-slate-900 text-white shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {FLOW_IMAGE_THINKING_LABELS[lvl]}
                          </button>
                        );
                      })}
                    </div>

                    {/* Output Count (x1 / x2 / x3 / x4) */}
                    <div
                      className="inline-flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded-lg tabular-nums"
                      title="单次出图数量"
                    >
                      {FLOW_IMAGE_OUTPUT_COUNTS.map((cnt) => {
                        const active = normalizeFlowImageOutputCount(activeTask?.count) === cnt;
                        return (
                          <button
                            key={cnt}
                            type="button"
                            onClick={() => onUpdateTask({ count: cnt })}
                            className={`px-2 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                              active
                                ? 'bg-slate-900 text-white shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            x{cnt}
                          </button>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <>
                    <select
                      aria-label="画幅比例"
                      value={activeTask?.aspectRatio === '16:9' ? '16:9' : '9:16'}
                      onChange={(e) =>
                        onUpdateTask({ aspectRatio: e.target.value as '16:9' | '9:16' })
                      }
                      className="px-2 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg outline-none focus:border-blue-400 cursor-pointer tabular-nums"
                    >
                      <option value="9:16">9:16 竖屏</option>
                      <option value="16:9">16:9 横屏</option>
                    </select>

                    <select
                      aria-label="生成时长"
                      value={activeTask?.duration || 5}
                      onChange={(e) =>
                        onUpdateTask({ duration: Math.max(3, Math.min(15, parseInt(e.target.value, 10) || 5)) })
                      }
                      className="px-2 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg outline-none focus:border-blue-400 cursor-pointer tabular-nums"
                    >
                      {DURATION_OPTIONS.map((sec) => (
                        <option key={sec} value={sec}>
                          {sec}秒
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label="生成分辨率"
                      value={activeTask?.resolution || '720p'}
                      onChange={(e) =>
                        onUpdateTask({ resolution: e.target.value as '360p' | '720p' })
                      }
                      className="px-2 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg outline-none focus:border-blue-400 cursor-pointer tabular-nums"
                    >
                      <option value="720p">720p</option>
                      <option value="360p">360p</option>
                    </select>

                    <label
                      className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg"
                      title="每条任务重复生成次数"
                    >
                      <span>×</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={countDraft}
                        onChange={(e) => handleCountDraftChange(e.target.value)}
                        onBlur={handleCountDraftBlur}
                        className="w-8 text-center font-mono font-semibold text-slate-800 outline-none tabular-nums"
                      />
                    </label>
                  </>
                )}
              </>
            ) : (
              <>
                <label
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg"
                  title="生成次数"
                >
                  <span>×</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={countDraft}
                    onChange={(e) => handleCountDraftChange(e.target.value)}
                    onBlur={handleCountDraftBlur}
                    className="w-8 text-center font-mono font-semibold text-slate-800 outline-none tabular-nums"
                  />
                </label>
              </>
            )}

            {/* Dispatch & Advanced Parameters Popover Trigger */}
            <button
              type="button"
              onClick={() => setOpenPopover((v) => (v === 'dispatch' ? null : 'dispatch'))}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition cursor-pointer whitespace-nowrap ${
                openPopover === 'dispatch'
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50 hover:text-slate-900'
              }`}
              title="调度方式与高级参数"
            >
              <SlidersHorizontal size={13} />
              <span className="hidden sm:inline">调度/更多</span>
            </button>

            {/* Primary Submit Button */}
            <button
              type="button"
              disabled={isExecuting || validTasksCount === 0}
              onClick={onExecute}
              className={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl text-xs font-semibold text-white transition cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-45 disabled:cursor-not-allowed ${
                isAiVideo
                  ? 'bg-indigo-600 hover:bg-indigo-700'
                  : 'bg-blue-600 hover:bg-blue-700'
              }`}
            >
              {isExecuting ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <ArrowUp size={14} strokeWidth={2.5} />
              )}
              <span>
                {isExecuting
                  ? '提交中...'
                  : validTasksCount > 1
                    ? `批量生成 (${validTasksCount})`
                    : isFlowImage
                      ? '生成图片'
                      : isAiVideo
                        ? '生成视频'
                        : '生成图片'}
              </span>
            </button>
          </div>
        </div>

        {/* Ultra-Quiet Live Dispatch Footer Line */}
        <div className="px-4 py-1.5 border-t border-slate-100 bg-white flex items-center justify-between gap-2 text-[11px] text-slate-500">
          <button
            type="button"
            onClick={() => setOpenPopover((v) => (v === 'dispatch' ? null : 'dispatch'))}
            className="hover:text-slate-800 transition cursor-pointer truncate text-left"
          >
            {renderDispatchSummary()}
          </button>
          <span className="hidden md:inline text-slate-400 whitespace-nowrap shrink-0">
            Ctrl+Enter 快捷提交 · 点击上方卡片可一键复用参数
          </span>
        </div>
      </div>
    </div>
  );
};
