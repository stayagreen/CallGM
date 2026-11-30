import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  BookMarked,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  CopyPlus,
  Cpu,
  Download,
  Film,
  Grid,
  Image as ImageIcon,
  LayoutGrid,
  List as ListIcon,
  Music,
  PauseCircle,
  Play,
  PlayCircle,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  DEFAULT_FLOW_DOWNLOAD_RESOLUTION,
  FLOW_IMAGE_THINKING_LABELS,
  getFlowImageAspectRatio,
  getFlowImageDownloadResolution,
  getFlowImageThinkingLevel,
  isFlowImageFilename,
  type FlowDownloadResolution,
  type FlowImageAspectRatio,
  type FlowImageDownloadResolution,
  type FlowImageThinkingLevel,
  type FlowMediaType,
} from '../lib/flowVideoDownload';
import type { PromptMediaItem, PromptTemplateType } from '../types/promptLibrary';

export interface RecordTask {
  id: string;
  prompt: string;
  images: string[];
  count: number;
  download: boolean;
  downloadedFiles?: string[];
  executor?: 'js' | 'cdp';
  mediaType?: FlowMediaType;
  aspectRatio?: FlowImageAspectRatio;
  resolution?: '360p' | '720p';
  downloadResolution?: FlowDownloadResolution;
  duration?: number;
  thinkingLevel?: FlowImageThinkingLevel;
  imageDownloadResolution?: FlowImageDownloadResolution;
  status?: 'pending' | 'running' | 'completed' | 'failed' | 'error' | 'paused';
}

export interface RecordFailoverLogItem {
  workerId: string;
  workerName: string;
  status: 'failed' | 'completed';
  category?: string;
  reason?: string;
  at: number;
}

export interface RecordJob {
  id: string;
  timestamp: number;
  tasks: RecordTask[];
  status: 'pending' | 'running' | 'client_rendering' | 'completed' | 'failed' | 'error' | 'paused';
  progress: number;
  statusMessage?: string;
  resultFiles?: string[];
  data?: any;
  userId?: number;
  username?: string;
  workerId?: string | null;
  workerName?: string | null;
  executionTarget?: 'pool' | 'local' | 'server';
  poolGroup?: string;
  failoverLog?: RecordFailoverLogItem[];
  videoDuration?: number;
}

interface TaskRecordsGalleryProps {
  scopeKey: 'image' | 'ai_video' | 'video_render';
  title: string;
  isAiVideo: boolean;
  isVideoRender?: boolean;
  disablePause?: boolean;
  jobs: RecordJob[];
  submittingJobs: RecordJob[];
  isAdmin: boolean;
  galleryUpdateToken: number;
  selectedIds: Set<string>;
  onSelectedIdsChange: (next: Set<string>) => void;
  onBatchAction: (action: 'pause' | 'pause_delete' | 'delete', overrideIds?: string[]) => Promise<boolean | void> | boolean | void;
  onRefresh?: () => void;
  onViewImage: (url: string) => void;
  onViewVideo?: (url: string) => void;
  onImportTask?: (task: RecordTask) => void;
  onUseImageForVideo?: (imageUrl: string) => void;
  onSaveAsPrompt?: (payload: { type: PromptTemplateType; prompt: string; media: PromptMediaItem[] }) => void;
  onImportVideoRenderJob?: (job: RecordJob) => void;
  onBatch4GridImport?: (job: RecordJob) => void;
  getCustomCoverSrc?: (job: RecordJob) => string;
  onThumbError?: (jobId: string) => void;
  emptyHint?: string;
  importButtonLabel?: string;
  isMediaPreviewOpen?: boolean;
  renderLegacyList: () => React.ReactNode;
}

type StatusFilter = 'all' | 'active' | 'completed' | 'failed';
type FlowMediaFilter = 'all' | 'video' | 'image';

const isRecordTaskFlowImage = (t?: RecordTask): boolean => {
  if (!t) return false;
  if (t.mediaType === 'image') return true;
  if (Array.isArray(t.downloadedFiles) && t.downloadedFiles.length > 0) {
    return t.downloadedFiles.every((f) => isFlowImageFilename(f));
  }
  return false;
};

const getJobFlowMediaKind = (job: RecordJob): 'image' | 'video' | 'mixed' => {
  const tasks = Array.isArray(job.tasks) ? job.tasks : [];
  if (tasks.length === 0) {
    const files = Array.isArray(job.resultFiles) ? job.resultFiles : [];
    if (files.length > 0 && files.every((f) => isFlowImageFilename(f))) return 'image';
    return 'video';
  }
  let hasImage = false;
  let hasVideo = false;
  for (const t of tasks) {
    if (isRecordTaskFlowImage(t)) hasImage = true;
    else hasVideo = true;
  }
  if (hasImage && hasVideo) return 'mixed';
  return hasImage ? 'image' : 'video';
};

const formatTimeHHMM = (ts: number): string => {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
};

const formatVideoDurationSeconds = (sec: number | null | undefined): string | null => {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return null;
  return `${Math.max(1, Math.round(sec))}s`;
};

const getJobVideoDurationSeconds = (job: RecordJob, isVideoRender: boolean): number | null => {
  if (typeof job.videoDuration === 'number' && Number.isFinite(job.videoDuration) && job.videoDuration > 0) {
    return job.videoDuration;
  }
  if (isVideoRender && Array.isArray(job.data?.storyboards) && job.data.storyboards.length > 0) {
    const total = job.data.storyboards.reduce(
      (sum: number, sb: any) => sum + (typeof sb?.duration === 'number' && Number.isFinite(sb.duration) ? sb.duration : Number(sb?.duration) || 0),
      0
    );
    if (total > 0) return total;
  }
  return null;
};

const getLocalDateKey = (ts: number): string => {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

const formatDateGroupLabel = (dateKey: string): { primary: string; secondary: string } => {
  if (dateKey === 'unknown') return { primary: '未知日期', secondary: '' };
  const [yStr, mStr, dStr] = dateKey.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const target = new Date(y, m - 1, d);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((today.getTime() - target.getTime()) / (24 * 60 * 60 * 1000));
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const wd = weekdays[target.getDay()] || '';
  const md = `${m}月${d}日`;

  if (diffDays === 0) return { primary: '今天', secondary: `${md} · ${wd}` };
  if (diffDays === 1) return { primary: '昨天', secondary: `${md} · ${wd}` };
  if (diffDays === 2) return { primary: '前天', secondary: `${md} · ${wd}` };
  if (y === now.getFullYear()) return { primary: md, secondary: wd };
  return { primary: `${y}年${md}`, secondary: wd };
};

const getJobResultFiles = (job: RecordJob): string[] => {
  const files: string[] = [];
  if (Array.isArray(job.tasks)) {
    for (const t of job.tasks) {
      if (Array.isArray(t?.downloadedFiles)) {
        for (const f of t.downloadedFiles) {
          if (f && !files.includes(f)) files.push(f);
        }
      }
    }
  }
  if (files.length === 0 && Array.isArray(job.resultFiles)) {
    for (const f of job.resultFiles) {
      if (f && !files.includes(f)) files.push(f);
    }
  }
  return files;
};

const getJobFirstRefImage = (job: RecordJob): string | null => {
  if (!Array.isArray(job.tasks)) return null;
  for (const t of job.tasks) {
    if (Array.isArray(t?.images) && t.images.length > 0 && t.images[0]) {
      const img = t.images[0];
      return img.startsWith('/uploads/') ? img.replace('/uploads/', '/api/thumbnails/uploads/') : img;
    }
  }
  return null;
};

const getJobPrimaryPrompt = (job: RecordJob, isVideoRender = false): string => {
  if (isVideoRender) {
    const title = typeof job.data?.xhsTitle === 'string' ? job.data.xhsTitle.trim() : '';
    if (title) return title;
    const sbs = Array.isArray(job.data?.storyboards) ? job.data.storyboards : [];
    for (const sb of sbs) {
      if (typeof sb?.text === 'string' && sb.text.trim()) return sb.text.trim();
    }
    if (job.data?.bgm) return `BGM: ${job.data.bgm}`;
    return `${sbs.length} 个分镜视频`;
  }
  if (!Array.isArray(job.tasks)) return '';
  for (const t of job.tasks) {
    if (typeof t?.prompt === 'string' && t.prompt.trim()) {
      return t.prompt.trim();
    }
  }
  return '';
};

const getVideoRenderOutputPaths = (job: RecordJob): { viewUrl: string | null; downloadUrl: string | null } => {
  const raw = job.resultFiles?.[0] || job.data?.outputVideo || '';
  if (!raw) return { viewUrl: null, downloadUrl: null };
  const viewUrl = raw.startsWith('/') ? raw : `/downloads/videos/${raw}`;
  const cleanPath = raw.startsWith('/downloads/videos/')
    ? raw.substring('/downloads/videos/'.length)
    : raw.startsWith('downloads/videos/')
      ? raw.substring('downloads/videos/'.length)
      : raw;
  const downloadUrl = `/api/video/download-apple?videoPath=${encodeURIComponent(cleanPath)}`;
  return { viewUrl, downloadUrl };
};

const getShortFailureReason = (job: RecordJob): string => {
  const msg = String(job.statusMessage || '').trim();
  if (!msg) return '执行失败';
  if (/timeout|超时/i.test(msg)) return '生成超时';
  if (/captcha|验证|login|登录/i.test(msg)) return '需验证登录';
  if (/credit|积分/i.test(msg)) return '积分不足';
  if (/offline|离线|disconnect/i.test(msg)) return '节点离线';
  if (/archive|编辑器/i.test(msg)) return '页面加载异常';
  if (/cancel|取消/i.test(msg)) return '任务取消';
  return msg.length > 18 ? `${msg.slice(0, 18)}…` : msg;
};

const isJobFailed = (status: RecordJob['status']) => status === 'failed' || status === 'error';
const isJobActive = (status: RecordJob['status']) =>
  status === 'running' || status === 'pending' || status === 'client_rendering';

export const TaskRecordsGallery: React.FC<TaskRecordsGalleryProps> = ({
  scopeKey,
  title,
  isAiVideo,
  isVideoRender = false,
  disablePause = false,
  jobs,
  submittingJobs,
  isAdmin,
  galleryUpdateToken,
  selectedIds,
  onSelectedIdsChange,
  onBatchAction,
  onRefresh,
  onViewImage,
  onViewVideo,
  onImportTask,
  onUseImageForVideo,
  onSaveAsPrompt,
  onImportVideoRenderJob,
  onBatch4GridImport,
  getCustomCoverSrc,
  onThumbError,
  emptyHint,
  importButtonLabel,
  isMediaPreviewOpen = false,
  renderLegacyList,
}) => {
  const viewStorageKey = `records_view_mode_${scopeKey}`;
  const [viewMode, setViewMode] = useState<'gallery' | 'legacy'>(() => {
    try {
      const saved = localStorage.getItem(viewStorageKey);
      return saved === 'legacy' ? 'legacy' : 'gallery';
    } catch {
      return 'gallery';
    }
  });

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [mediaFilter, setMediaFilter] = useState<FlowMediaFilter>('all');
  const [userFilter, setUserFilter] = useState<string>('all');
  const [selectMode, setSelectMode] = useState(false);
  const [collapsedDates, setCollapsedDates] = useState<Set<string>>(new Set());
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [reusedJobId, setReusedJobId] = useState<string | null>(null);
  const [failedThumbs, setFailedThumbs] = useState<Set<string>>(new Set());

  const triggerQuickReuse = (jobId: string, task: RecordTask) => {
    if (!onImportTask) return;
    onImportTask(task);
    setReusedJobId(jobId);
    window.setTimeout(() => {
      setReusedJobId((prev) => (prev === jobId ? null : prev));
    }, 1200);
  };

  const toggleViewMode = () => {
    setViewMode((prev) => {
      const next = prev === 'gallery' ? 'legacy' : 'gallery';
      try {
        localStorage.setItem(viewStorageKey, next);
      } catch {}
      return next;
    });
  };

  // Combine submitting optimistic jobs + persisted jobs
  const combinedJobs = useMemo(() => {
    const submittingMapped: Array<RecordJob & { __submitting?: boolean }> = submittingJobs.map((j) => ({
      ...j,
      __submitting: true,
    }));
    const sortedJobs = [...jobs].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return [...submittingMapped, ...sortedJobs];
  }, [jobs, submittingJobs]);

  // Available usernames for admin quick filter
  const usernames = useMemo(() => {
    if (!isAdmin) return [];
    const set = new Set<string>();
    for (const j of jobs) {
      if (j.username) set.add(j.username);
    }
    return Array.from(set).sort();
  }, [isAdmin, jobs]);

  // Status counts (after userFilter + searchQuery so numbers match current view)
  const searchScopedJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return combinedJobs.filter((job) => {
      if (isAdmin && userFilter !== 'all' && (job.username || '未知用户') !== userFilter) {
        return false;
      }
      if (!q) return true;
      const promptText = (job.tasks || []).map((t) => t.prompt || '').join(' ').toLowerCase();
      const sbText = isVideoRender
        ? [
            job.data?.xhsTitle || '',
            job.data?.xhsBody || '',
            job.data?.bgm || '',
            ...((job.data?.storyboards || []).map((s: any) => s?.text || '')),
          ]
            .join(' ')
            .toLowerCase()
        : '';
      const workerText = String(job.workerName || '').toLowerCase();
      const userText = String(job.username || '').toLowerCase();
      const msgText = String(job.statusMessage || '').toLowerCase();
      return (
        promptText.includes(q) ||
        sbText.includes(q) ||
        workerText.includes(q) ||
        userText.includes(q) ||
        msgText.includes(q) ||
        String(job.id || '').toLowerCase().includes(q)
      );
    });
  }, [combinedJobs, isAdmin, userFilter, searchQuery, isVideoRender]);

  const mediaScopedJobs = useMemo(() => {
    if (!isAiVideo || mediaFilter === 'all') return searchScopedJobs;
    return searchScopedJobs.filter((j) => {
      const kind = getJobFlowMediaKind(j);
      if (mediaFilter === 'image') return kind === 'image' || kind === 'mixed';
      return kind === 'video' || kind === 'mixed';
    });
  }, [searchScopedJobs, isAiVideo, mediaFilter]);

  const counts = useMemo(() => {
    let active = 0;
    let completed = 0;
    let failed = 0;
    for (const j of mediaScopedJobs) {
      if (isJobActive(j.status)) active++;
      else if (j.status === 'completed') completed++;
      else if (isJobFailed(j.status)) failed++;
    }
    return { all: mediaScopedJobs.length, active, completed, failed };
  }, [mediaScopedJobs]);

  const filteredJobs = useMemo(() => {
    if (statusFilter === 'all') return mediaScopedJobs;
    return mediaScopedJobs.filter((j) => {
      if (statusFilter === 'active') return isJobActive(j.status);
      if (statusFilter === 'completed') return j.status === 'completed';
      if (statusFilter === 'failed') return isJobFailed(j.status);
      return true;
    });
  }, [mediaScopedJobs, statusFilter]);

  // Date-grouped sections (ordered newest date first)
  const dateGroups = useMemo(() => {
    const map = new Map<string, Array<RecordJob & { __submitting?: boolean }>>();
    for (const job of filteredJobs) {
      const key = getLocalDateKey(job.timestamp);
      const list = map.get(key);
      if (list) list.push(job);
      else map.set(key, [job]);
    }
    return Array.from(map.entries()).map(([dateKey, items]) => ({
      dateKey,
      ...formatDateGroupLabel(dateKey),
      items,
    }));
  }, [filteredJobs]);

  // Flat navigable list for detail modal (excludes optimistic submitting placeholders)
  const navigableJobs = useMemo(
    () => filteredJobs.filter((j) => !(j as any).__submitting),
    [filteredJobs]
  );

  const activeJobIndex = useMemo(
    () => (activeJobId ? navigableJobs.findIndex((j) => j.id === activeJobId) : -1),
    [activeJobId, navigableJobs]
  );

  const activeJob = activeJobIndex >= 0 ? navigableJobs[activeJobIndex] : null;

  // Keyboard navigation inside detail modal (paused while upper video/image lightbox is open)
  useEffect(() => {
    if (!activeJobId || isMediaPreviewOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setActiveJobId(null);
      } else if (e.key === 'ArrowLeft' && activeJobIndex > 0) {
        setActiveJobId(navigableJobs[activeJobIndex - 1].id);
      } else if (e.key === 'ArrowRight' && activeJobIndex >= 0 && activeJobIndex < navigableJobs.length - 1) {
        setActiveJobId(navigableJobs[activeJobIndex + 1].id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeJobId, activeJobIndex, navigableJobs, isMediaPreviewOpen]);

  // Exit multi-select cleanly clears selections
  const exitSelectMode = () => {
    setSelectMode(false);
    if (selectedIds.size > 0) onSelectedIdsChange(new Set());
  };

  const toggleSelectOne = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onSelectedIdsChange(next);
  };

  const selectableFilteredIds = useMemo(
    () => navigableJobs.map((j) => j.id),
    [navigableJobs]
  );

  const allFilteredSelected =
    selectableFilteredIds.length > 0 && selectableFilteredIds.every((id) => selectedIds.has(id));

  const toggleSelectAllFiltered = () => {
    if (allFilteredSelected) {
      const next = new Set(selectedIds);
      selectableFilteredIds.forEach((id) => next.delete(id));
      onSelectedIdsChange(next);
    } else {
      const next = new Set(selectedIds);
      selectableFilteredIds.forEach((id) => next.add(id));
      onSelectedIdsChange(next);
    }
  };

  const toggleSelectDateGroup = (items: Array<RecordJob & { __submitting?: boolean }>) => {
    const ids = items.filter((j) => !j.__submitting).map((j) => j.id);
    if (ids.length === 0) return;
    const allInGroup = ids.every((id) => selectedIds.has(id));
    const next = new Set(selectedIds);
    if (allInGroup) ids.forEach((id) => next.delete(id));
    else ids.forEach((id) => next.add(id));
    onSelectedIdsChange(next);
  };

  const toggleDateCollapse = (dateKey: string) => {
    setCollapsedDates((prev) => {
      const next = new Set(prev);
      if (next.has(dateKey)) next.delete(dateKey);
      else next.add(dateKey);
      return next;
    });
  };

  const copyPrompt = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
    } catch {}
  };

  const handleSingleModalAction = async (action: 'pause' | 'delete', job: RecordJob) => {
    const nextCandidate =
      activeJobIndex < navigableJobs.length - 1
        ? navigableJobs[activeJobIndex + 1]?.id
        : activeJobIndex > 0
          ? navigableJobs[activeJobIndex - 1]?.id
          : null;
    const result = await onBatchAction(action, [job.id]);
    if (action === 'delete' && result !== false) {
      setActiveJobId(nextCandidate);
    }
  };

  // Legacy waterfall mode: render compact header switcher + original view untouched
  if (viewMode === 'legacy') {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-end -mb-2">
          <button
            type="button"
            onClick={toggleViewMode}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 hover:text-slate-900 transition cursor-pointer whitespace-nowrap"
            title="切换为按日期小卡视图"
          >
            <LayoutGrid size={14} />
            切回小卡视图
          </button>
        </div>
        {renderLegacyList()}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Compact Single-Elevation Header & Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-2xl px-4 py-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-baseline gap-2.5 min-w-0">
            <h2 className="text-lg font-bold text-slate-900 tracking-tight whitespace-nowrap">{title}</h2>
            <span className="text-xs text-slate-400 tabular-nums whitespace-nowrap">
              共 {combinedJobs.length} 条
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Search Input */}
            <div className="relative">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜提示词 / 节点 / 报错..."
                className="w-44 sm:w-56 pl-8 pr-7 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800 placeholder:text-slate-400 focus:bg-white focus:border-blue-400 focus:outline-none transition"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                  aria-label="清空搜索"
                >
                  <X size={13} />
                </button>
              )}
            </div>

            {/* Admin Account Filter */}
            {isAdmin && usernames.length > 1 && (
              <select
                value={userFilter}
                onChange={(e) => setUserFilter(e.target.value)}
                className="px-2.5 py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg text-slate-700 focus:bg-white focus:border-blue-400 focus:outline-none cursor-pointer"
                aria-label="按账号筛选"
              >
                <option value="all">全部账号 ({usernames.length})</option>
                {usernames.map((u) => (
                  <option key={u} value={u}>{u}</option>
                ))}
              </select>
            )}

            {/* Multi-select toggle */}
            <button
              type="button"
              onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition cursor-pointer whitespace-nowrap shrink-0 ${
                selectMode
                  ? 'bg-slate-900 text-white border-slate-900 hover:bg-slate-800'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              {selectMode ? '完成' : '多选'}
            </button>

            {/* Optional refresh icon */}
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                className="p-1.5 text-slate-500 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 hover:text-slate-900 transition cursor-pointer shrink-0"
                title="刷新记录"
                aria-label="刷新记录"
              >
                <RefreshCw size={15} />
              </button>
            )}

            {/* Legacy waterfall list toggle icon */}
            <button
              type="button"
              onClick={toggleViewMode}
              className="p-1.5 text-slate-500 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 hover:text-slate-900 transition cursor-pointer shrink-0"
              title="切换旧列表"
              aria-label="切换旧列表"
            >
              <ListIcon size={15} />
            </button>
          </div>
        </div>

        {/* Status + Flow Media Segmented Tabs + Conditional Multi-Select Action Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg">
              {(
                [
                  { key: 'all', label: '全部', count: counts.all },
                  { key: 'active', label: '进行中', count: counts.active },
                  { key: 'completed', label: '已完成', count: counts.completed },
                  { key: 'failed', label: '失败', count: counts.failed },
                ] as Array<{ key: StatusFilter; label: string; count: number }>
              ).map((tab) => {
                const active = statusFilter === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setStatusFilter(tab.key)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
                      active
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <span>{tab.label}</span>
                    <span
                      className={`tabular-nums text-[11px] ${
                        active
                          ? tab.key === 'failed' && tab.count > 0
                            ? 'text-rose-600 font-semibold'
                            : 'text-slate-500'
                          : 'text-slate-400'
                      }`}
                    >
                      {tab.count}
                    </span>
                  </button>
                );
              })}
            </div>

            {isAiVideo && (
              <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg" role="group" aria-label="按类型筛选">
                {(
                  [
                    { key: 'all', label: '全部作品' },
                    { key: 'video', label: '视频' },
                    { key: 'image', label: '图片' },
                  ] as Array<{ key: FlowMediaFilter; label: string }>
                ).map((item) => {
                  const active = mediaFilter === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setMediaFilter(item.key)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition cursor-pointer whitespace-nowrap ${
                        active
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {selectMode && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <button
                type="button"
                onClick={toggleSelectAllFiltered}
                className="px-2.5 py-1 font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition cursor-pointer whitespace-nowrap"
              >
                {allFilteredSelected ? '取消全选' : `全选当前 (${selectableFilteredIds.length})`}
              </button>
              <span className="text-slate-400 tabular-nums">已选 {selectedIds.size}</span>
              {!disablePause && (
                <>
                  <button
                    type="button"
                    disabled={selectedIds.size === 0}
                    onClick={() => onBatchAction('pause')}
                    className="px-2.5 py-1 font-medium text-amber-700 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded-md transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                  >
                    暂停
                  </button>
                  <button
                    type="button"
                    disabled={selectedIds.size === 0}
                    onClick={() => onBatchAction('pause_delete')}
                    className="px-2.5 py-1 font-medium text-rose-700 bg-rose-50 border border-rose-200 hover:bg-rose-100 rounded-md transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                  >
                    暂停并删除
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={selectedIds.size === 0}
                onClick={() => onBatchAction('delete')}
                className={`px-2.5 py-1 font-medium rounded-md transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap ${
                  disablePause
                    ? 'text-rose-700 bg-rose-50 border border-rose-200 hover:bg-rose-100'
                    : 'text-slate-600 bg-white border border-slate-200 hover:bg-slate-50'
                }`}
              >
                {disablePause ? '批量删除' : '仅删记录'}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Empty States */}
      {combinedJobs.length === 0 ? (
        <div className="text-center py-14 text-slate-400 bg-white rounded-2xl border border-slate-200 border-dashed">
          {isAiVideo ? (
            <Film className="w-10 h-10 mx-auto mb-2.5 text-slate-300" />
          ) : (
            <ImageIcon className="w-10 h-10 mx-auto mb-2.5 text-slate-300" />
          )}
          <p className="text-sm font-medium text-slate-600">
            {isAiVideo ? '暂无 Flow 创作记录' : '暂无任务记录'}
          </p>
          {emptyHint && (
            <p className="text-xs text-slate-400 mt-1.5 max-w-md mx-auto px-4">{emptyHint}</p>
          )}
        </div>
      ) : filteredJobs.length === 0 ? (
        <div className="text-center py-12 text-slate-400 bg-white rounded-2xl border border-slate-200">
          <p className="text-sm text-slate-500 mb-2">当前筛选条件下没有匹配的记录</p>
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              setStatusFilter('all');
              setMediaFilter('all');
              setUserFilter('all');
            }}
            className="text-xs font-medium text-blue-600 hover:text-blue-700 underline cursor-pointer"
          >
            重置筛选条件
          </button>
        </div>
      ) : (
        /* Date-Grouped 9:16 High-Density Grid */
        <div className="space-y-5">
          {dateGroups.map((group) => {
            const isCollapsed = collapsedDates.has(group.dateKey);
            const selectableInGroup = group.items.filter((j) => !j.__submitting);
            const allGroupSelected =
              selectableInGroup.length > 0 && selectableInGroup.every((j) => selectedIds.has(j.id));

            return (
              <section key={group.dateKey} className="space-y-2.5">
                {/* Quiet Date Divider Header */}
                <div className="flex items-center justify-between gap-2 pb-1 border-b border-slate-200/80">
                  <button
                    type="button"
                    onClick={() => toggleDateCollapse(group.dateKey)}
                    className="flex items-center gap-2 text-left group cursor-pointer"
                  >
                    {isCollapsed ? (
                      <ChevronRight size={15} className="text-slate-400 group-hover:text-slate-700 transition" />
                    ) : (
                      <ChevronDown size={15} className="text-slate-400 group-hover:text-slate-700 transition" />
                    )}
                    <span className="text-sm font-semibold text-slate-800">{group.primary}</span>
                    {group.secondary && (
                      <span className="text-xs text-slate-400">{group.secondary}</span>
                    )}
                    <span className="text-xs text-slate-400 tabular-nums">· {group.items.length} 条</span>
                  </button>

                  {selectMode && selectableInGroup.length > 0 && (
                    <button
                      type="button"
                      onClick={() => toggleSelectDateGroup(group.items)}
                      className="text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer whitespace-nowrap"
                    >
                      {allGroupSelected ? '取消当天' : '选当天'}
                    </button>
                  )}
                </div>

                {/* High-Density 9:16 Mini-Card Grid (~14-18 cards per desktop row) */}
                {!isCollapsed && (
                  <div className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(78px,1fr))] sm:[grid-template-columns:repeat(auto-fill,minmax(84px,1fr))]">
                    {group.items.map((job) => {
                      const isSubmitting = Boolean(job.__submitting);
                      const isSelected = !isSubmitting && selectedIds.has(job.id);
                      const resultFiles = getJobResultFiles(job);
                      const firstFile = resultFiles[0] || null;
                      const refThumb = getJobFirstRefImage(job);
                      const prompt = getJobPrimaryPrompt(job, isVideoRender);
                      const timeStr = formatTimeHHMM(job.timestamp);
                      const failed = isJobFailed(job.status);
                      const active = isJobActive(job.status) || isSubmitting;
                      const paused = job.status === 'paused';
                      const storyboardCount = isVideoRender ? (job.data?.storyboards?.length || 0) : 0;

                      const flowKind = isAiVideo ? getJobFlowMediaKind(job) : 'video';
                      const firstIsFlowImage = Boolean(
                        isAiVideo && ((firstFile && isFlowImageFilename(firstFile)) || flowKind === 'image')
                      );
                      const isVideoCard = isVideoRender || (isAiVideo && !firstIsFlowImage);
                      const videoDurationLabel = isVideoCard
                        ? formatVideoDurationSeconds(getJobVideoDurationSeconds(job, isVideoRender))
                        : null;

                      let mediaThumbUrl: string | null = null;
                      if (isVideoRender && getCustomCoverSrc) {
                        mediaThumbUrl = getCustomCoverSrc(job) || null;
                      } else if (firstFile) {
                        if (isAiVideo && !firstIsFlowImage) {
                          const cleanVid = firstFile.replace(/^downloads\/videos\//, '');
                          mediaThumbUrl = `/api/thumbnails/videos/${cleanVid.replace(/\.[^/.]+$/, '.jpg')}?t=${galleryUpdateToken}`;
                        } else {
                          const cleanImg = firstFile.replace(/^downloads\//, '');
                          mediaThumbUrl = `/api/thumbnails/downloads/${cleanImg}?t=${galleryUpdateToken}`;
                        }
                      }
                      const thumbBroken = mediaThumbUrl ? failedThumbs.has(mediaThumbUrl) : false;
                      const showMediaThumb = Boolean(mediaThumbUrl && !thumbBroken);

                      const primaryTask = job.tasks?.[0] || null;
                      const canQuickReuse = Boolean(onImportTask && primaryTask && !selectMode && !isSubmitting);
                      const isJustReused = reusedJobId === job.id;

                      const handleCardClick = () => {
                        if (isSubmitting) return;
                        if (selectMode) {
                          toggleSelectOne(job.id);
                        } else {
                          setActiveJobId(job.id);
                        }
                      };

                      const handleCardKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleCardClick();
                        }
                      };

                      const renderQuickReuseButton = (tone: 'dark' | 'light') => {
                        if (!canQuickReuse || !primaryTask) return null;
                        const label = importButtonLabel || '复用参数到创作栏';
                        return (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              triggerQuickReuse(job.id, primaryTask);
                            }}
                            title={isJustReused ? '已复用参数到创作栏' : label}
                            aria-label={label}
                            className={`absolute top-1.5 left-1.5 z-30 w-6 h-6 rounded-lg flex items-center justify-center transition duration-150 cursor-pointer shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${
                              isJustReused
                                ? 'bg-emerald-500 text-white scale-105'
                                : tone === 'light'
                                  ? 'bg-white/90 text-slate-600 border border-slate-200/90 hover:bg-blue-600 hover:text-white hover:border-blue-600 hover:scale-105'
                                  : 'bg-black/50 text-white/95 backdrop-blur-[2px] border border-white/15 hover:bg-blue-600 hover:border-blue-500 hover:scale-105'
                            }`}
                          >
                            {isJustReused ? <Check size={12} strokeWidth={3} /> : <CopyPlus size={12} />}
                          </button>
                        );
                      };

                      // Fixed-style Failed Card
                      if (failed) {
                        return (
                          <div
                            key={job.id}
                            role="button"
                            tabIndex={0}
                            onClick={handleCardClick}
                            onKeyDown={handleCardKeyDown}
                            title={prompt ? `${timeStr} · 失败：${job.statusMessage || '执行失败'}\n${prompt}` : `${timeStr} · 执行失败`}
                            className={`group relative aspect-[9/16] w-full rounded-xl overflow-hidden text-left border transition duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                              isSelected
                                ? 'bg-rose-100/90 border-blue-600 ring-2 ring-blue-500/70 ring-offset-1'
                                : 'bg-rose-50/90 border-rose-200 hover:bg-rose-100/80 hover:border-rose-300'
                            }`}
                          >
                            {/* Subtle reference thumbnail watermark when available */}
                            {refThumb && (
                              <img
                                src={refThumb}
                                alt=""
                                referrerPolicy="no-referrer"
                                loading="lazy"
                                className="absolute inset-0 w-full h-full object-cover opacity-[0.08] grayscale pointer-events-none"
                              />
                            )}

                            {/* Fixed Error Center Layout */}
                            <div className="relative z-10 h-full w-full p-2 flex flex-col items-center justify-center text-center">
                              <AlertCircle size={20} className="text-rose-500 mb-1 shrink-0" />
                              <span className="text-[11px] font-bold text-rose-700 leading-tight">失败</span>
                              <span className="mt-1 text-[10px] leading-snug text-rose-600/90 line-clamp-2 break-all px-0.5">
                                {getShortFailureReason(job)}
                              </span>
                            </div>

                            {/* Hover Prompt Quick Peek */}
                            {!selectMode && prompt && (
                              <div className={`absolute inset-0 z-20 bg-slate-900/88 p-2 ${canQuickReuse ? 'pt-8' : ''} flex flex-col justify-between opacity-0 group-hover:opacity-100 transition-opacity duration-150 pointer-events-none`}>
                                <p className="text-[10px] leading-snug text-white/95 line-clamp-5 break-words">
                                  {prompt}
                                </p>
                                <span className="text-[9px] text-rose-300 truncate">
                                  {job.workerName || getShortFailureReason(job)}
                                </span>
                              </div>
                            )}

                            {renderQuickReuseButton('light')}

                            {/* Bottom Timestamp */}
                            <div className="absolute inset-x-0 bottom-0 z-10 px-1.5 py-1 flex items-center justify-between text-[10px] text-rose-700/80 bg-rose-100/60 tabular-nums">
                              <span>{timeStr}</span>
                              {job.tasks.length > 1 && <span>{job.tasks.length}项</span>}
                            </div>

                            {/* Multi-select checkbox */}
                            {selectMode && (
                              <div
                                className={`absolute top-1.5 left-1.5 z-30 w-4 h-4 rounded flex items-center justify-center border transition ${
                                  isSelected
                                    ? 'bg-blue-600 border-blue-600 text-white'
                                    : 'bg-white/90 border-slate-300'
                                }`}
                              >
                                {isSelected && <Check size={11} strokeWidth={3} />}
                              </div>
                            )}
                          </div>
                        );
                      }

                      // Paused Fixed-Style Card
                      if (paused) {
                        return (
                          <div
                            key={job.id}
                            role="button"
                            tabIndex={0}
                            onClick={handleCardClick}
                            onKeyDown={handleCardKeyDown}
                            title={prompt ? `${timeStr} · 已暂停\n${prompt}` : `${timeStr} · 已暂停`}
                            className={`group relative aspect-[9/16] w-full rounded-xl overflow-hidden text-left border transition duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                              isSelected
                                ? 'bg-slate-200 border-blue-600 ring-2 ring-blue-500/70 ring-offset-1'
                                : 'bg-slate-100 border-slate-200 hover:bg-slate-200/70 hover:border-slate-300'
                            }`}
                          >
                            {refThumb && (
                              <img
                                src={refThumb}
                                alt=""
                                referrerPolicy="no-referrer"
                                loading="lazy"
                                className="absolute inset-0 w-full h-full object-cover opacity-15 grayscale pointer-events-none"
                              />
                            )}
                            <div className="relative z-10 h-full w-full p-2 flex flex-col items-center justify-center text-center">
                              <PauseCircle size={20} className="text-slate-400 mb-1 shrink-0" />
                              <span className="text-[11px] font-semibold text-slate-600">已暂停</span>
                            </div>

                            {!selectMode && prompt && (
                              <div className={`absolute inset-0 z-20 bg-slate-900/85 p-2 ${canQuickReuse ? 'pt-8' : ''} flex flex-col justify-between opacity-0 group-hover:opacity-100 transition-opacity duration-150 pointer-events-none`}>
                                <p className="text-[10px] leading-snug text-white/95 line-clamp-5 break-words">
                                  {prompt}
                                </p>
                                <span className="text-[9px] text-slate-300 tabular-nums">{timeStr}</span>
                              </div>
                            )}

                            {renderQuickReuseButton('light')}

                            <div className="absolute inset-x-0 bottom-0 z-10 px-1.5 py-1 flex items-center justify-between text-[10px] text-slate-500 bg-slate-200/60 tabular-nums">
                              <span>{timeStr}</span>
                              {job.tasks.length > 1 && <span>{job.tasks.length}项</span>}
                            </div>

                            {selectMode && (
                              <div
                                className={`absolute top-1.5 left-1.5 z-30 w-4 h-4 rounded flex items-center justify-center border transition ${
                                  isSelected
                                    ? 'bg-blue-600 border-blue-600 text-white'
                                    : 'bg-white/90 border-slate-300'
                                }`}
                              >
                                {isSelected && <Check size={11} strokeWidth={3} />}
                              </div>
                            )}
                          </div>
                        );
                      }

                      // Running / Pending / Submitting Card
                      if (active) {
                        const pct = Math.max(0, Math.min(100, Math.round(job.progress || 0)));
                        const radius = 15;
                        const circumference = 2 * Math.PI * radius;
                        const dashOffset = circumference - (pct / 100) * circumference;

                        return (
                          <div
                            key={job.id}
                            role="button"
                            tabIndex={0}
                            onClick={handleCardClick}
                            onKeyDown={handleCardKeyDown}
                            title={prompt ? `${timeStr} · ${job.statusMessage || '执行中'}\n${prompt}` : `${timeStr} · 执行中`}
                            className={`group relative aspect-[9/16] w-full rounded-xl overflow-hidden text-left border transition duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                              isSelected
                                ? 'bg-slate-900 border-blue-600 ring-2 ring-blue-500/70 ring-offset-1'
                                : 'bg-slate-900 border-blue-300 hover:border-blue-500'
                            }`}
                          >
                            {(showMediaThumb || refThumb) ? (
                              <img
                                src={(showMediaThumb ? mediaThumbUrl : refThumb) || ''}
                                alt=""
                                referrerPolicy="no-referrer"
                                loading="lazy"
                                className="absolute inset-0 w-full h-full object-cover opacity-35"
                              />
                            ) : (
                              <div className="absolute inset-0 bg-gradient-to-b from-slate-800 to-slate-900" />
                            )}

                            <div className="relative z-10 h-full w-full p-2 flex flex-col items-center justify-center text-center">
                              <div className="relative w-10 h-10 flex items-center justify-center">
                                <svg className="w-10 h-10 -rotate-90" viewBox="0 0 36 36">
                                  <circle
                                    cx="18"
                                    cy="18"
                                    r={radius}
                                    fill="none"
                                    stroke="rgba(255,255,255,0.18)"
                                    strokeWidth="2.5"
                                  />
                                  <circle
                                    cx="18"
                                    cy="18"
                                    r={radius}
                                    fill="none"
                                    stroke="#60a5fa"
                                    strokeWidth="2.5"
                                    strokeLinecap="round"
                                    strokeDasharray={circumference}
                                    strokeDashoffset={job.status === 'running' ? dashOffset : circumference * 0.72}
                                    className={job.status === 'running' ? 'transition-all duration-300' : 'origin-center animate-spin'}
                                  />
                                </svg>
                                <span className="absolute text-[10px] font-bold text-white tabular-nums">
                                  {job.status === 'running' || job.status === 'client_rendering' ? `${pct}%` : '…'}
                                </span>
                              </div>
                              <span className="mt-1 text-[10px] font-medium text-blue-200 leading-tight">
                                {isSubmitting
                                  ? '提交中'
                                  : job.status === 'client_rendering'
                                    ? '本地压制'
                                    : job.status === 'running'
                                      ? (isVideoRender ? '渲染中' : '生成中')
                                      : '排队中'}
                              </span>
                            </div>

                            {renderQuickReuseButton('dark')}

                            <div className="absolute inset-x-0 bottom-0 z-10 px-1.5 py-1 flex items-center justify-between text-[10px] text-white/85 bg-gradient-to-t from-black/75 to-transparent tabular-nums">
                              <span>{timeStr}</span>
                              {isVideoRender
                                ? storyboardCount > 0 && <span>{storyboardCount}P</span>
                                : job.tasks.length > 1 && <span>{job.tasks.length}项</span>}
                            </div>

                            {selectMode && !isSubmitting && (
                              <div
                                className={`absolute top-1.5 left-1.5 z-30 w-4 h-4 rounded flex items-center justify-center border transition ${
                                  isSelected
                                    ? 'bg-blue-600 border-blue-600 text-white'
                                    : 'bg-white/90 border-slate-300'
                                }`}
                              >
                                {isSelected && <Check size={11} strokeWidth={3} />}
                              </div>
                            )}
                          </div>
                        );
                      }

                      // Completed Visual Mini-Card (9:16)
                      return (
                        <div
                          key={job.id}
                          role="button"
                          tabIndex={0}
                          onClick={handleCardClick}
                          onKeyDown={handleCardKeyDown}
                          title={prompt ? `${timeStr}\n${prompt}` : timeStr}
                          className={`group relative aspect-[9/16] w-full rounded-xl overflow-hidden text-left border transition duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                            isSelected
                              ? 'bg-slate-900 border-blue-600 ring-2 ring-blue-500/70 ring-offset-1'
                              : 'bg-slate-900 border-slate-200 hover:border-slate-400'
                          }`}
                        >
                          {showMediaThumb && mediaThumbUrl ? (
                            <img
                              src={mediaThumbUrl}
                              alt={prompt ? prompt.slice(0, 40) : '任务成品'}
                              referrerPolicy="no-referrer"
                              loading="lazy"
                              onError={() => {
                                onThumbError?.(job.id);
                                setFailedThumbs((prev) => {
                                  if (prev.has(mediaThumbUrl!)) return prev;
                                  const next = new Set(prev);
                                  next.add(mediaThumbUrl!);
                                  return next;
                                });
                              }}
                              className="absolute inset-0 w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.04]"
                            />
                          ) : refThumb ? (
                            <img
                              src={refThumb}
                              alt={prompt ? prompt.slice(0, 40) : '参考图'}
                              referrerPolicy="no-referrer"
                              loading="lazy"
                              className="absolute inset-0 w-full h-full object-cover opacity-80 transition-transform duration-200 group-hover:scale-[1.04]"
                            />
                          ) : (
                            <div className="absolute inset-0 bg-gradient-to-b from-slate-700 to-slate-900 flex flex-col items-center justify-center p-2 text-slate-300">
                              {(isAiVideo && !firstIsFlowImage) || isVideoRender ? <Film size={20} /> : <ImageIcon size={20} />}
                              <span className="mt-1 text-[10px] text-slate-400">已完成</span>
                            </div>
                          )}

                          {/* Subtle Video Play / Flow Image Affordance (top-right, unboxed) */}
                          {(isAiVideo || isVideoRender) && !selectMode && (
                            <div
                              className={`absolute top-1.5 right-1.5 z-10 h-5 rounded-full bg-black/45 flex items-center justify-center text-white/95 pointer-events-none ${
                                !isVideoRender && !firstIsFlowImage && videoDurationLabel && resultFiles.length > 1
                                  ? 'px-1.5 gap-0.5 text-[9px] font-semibold tabular-nums'
                                  : 'w-5'
                              }`}
                            >
                              {firstIsFlowImage ? (
                                <ImageIcon size={10} />
                              ) : (
                                <>
                                  <Play size={10} className="fill-current ml-0.5" />
                                  {!isVideoRender && videoDurationLabel && resultFiles.length > 1 && (
                                    <span>×{resultFiles.length}</span>
                                  )}
                                </>
                              )}
                            </div>
                          )}

                          {/* Hover Prompt Preview Overlay */}
                          {!selectMode && (
                            <div className={`absolute inset-0 z-20 bg-gradient-to-t from-black/88 via-black/55 to-black/35 p-2 ${canQuickReuse ? 'pt-8' : ''} flex flex-col justify-between opacity-0 group-hover:opacity-100 transition-opacity duration-150 pointer-events-none`}>
                              <p className="text-[10px] leading-snug text-white line-clamp-5 break-words">
                                {prompt || '点击查看详情'}
                              </p>
                              <div className="flex items-center justify-between gap-1 text-[9px] text-white/80 tabular-nums">
                                <span className="truncate">
                                  {isAdmin && userFilter === 'all' && job.username
                                    ? job.username
                                    : isVideoRender
                                      ? (job.data?.bgm || `${storyboardCount}P`)
                                      : (job.workerName || timeStr)}
                                </span>
                                {videoDurationLabel ? (
                                  <span className="shrink-0 font-semibold text-white">{videoDurationLabel}</span>
                                ) : isVideoRender ? (
                                  storyboardCount > 0 && <span className="shrink-0">{storyboardCount}P</span>
                                ) : (
                                  resultFiles.length > 1 && <span className="shrink-0">×{resultFiles.length}</span>
                                )}
                              </div>
                            </div>
                          )}

                          {renderQuickReuseButton('dark')}

                          {/* Bottom Measured Scrim with Timestamp & Video Duration / Multi-file Count */}
                          <div className="absolute inset-x-0 bottom-0 z-10 px-1.5 pt-4 pb-1 bg-gradient-to-t from-black/80 via-black/30 to-transparent flex items-center justify-between gap-1 text-[10px] text-white/95 tabular-nums group-hover:opacity-0 transition-opacity duration-150">
                            <span>{timeStr}</span>
                            {videoDurationLabel ? (
                              <span className="font-semibold drop-shadow-[0_1px_1px_rgba(0,0,0,0.65)]">{videoDurationLabel}</span>
                            ) : isVideoRender ? (
                              storyboardCount > 0 && <span className="font-semibold">{storyboardCount}P</span>
                            ) : (
                              resultFiles.length > 1 && <span className="font-semibold">×{resultFiles.length}</span>
                            )}
                          </div>

                          {/* Multi-select checkbox */}
                          {selectMode && (
                            <div
                              className={`absolute top-1.5 left-1.5 z-30 w-4 h-4 rounded flex items-center justify-center border transition ${
                                isSelected
                                  ? 'bg-blue-600 border-blue-600 text-white'
                                  : 'bg-white/90 border-slate-300'
                              }`}
                            >
                              {isSelected && <Check size={11} strokeWidth={3} />}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* Detail Lightbox Modal with Prev / Next Album Navigation */}
      {activeJob && (
        <div
          className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-5"
          onClick={() => setActiveJobId(null)}
        >
          <div
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-4xl max-h-[88vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0 flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <span className="text-sm font-bold text-slate-900 tabular-nums">
                  {new Date(activeJob.timestamp).toLocaleString()}
                </span>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span
                  className={`inline-flex items-center gap-1 text-xs font-semibold ${
                    activeJob.status === 'completed'
                      ? 'text-emerald-700'
                      : isJobFailed(activeJob.status)
                        ? 'text-rose-600'
                        : activeJob.status === 'paused'
                          ? 'text-slate-500'
                          : 'text-blue-600'
                  }`}
                >
                  {activeJob.status === 'completed' && <CheckCircle2 size={14} />}
                  {isJobFailed(activeJob.status) && <AlertCircle size={14} />}
                  {activeJob.status === 'paused' && <PauseCircle size={14} />}
                  {activeJob.status === 'client_rendering' && <Cpu size={14} />}
                  {(activeJob.status === 'running' || activeJob.status === 'pending') && <Clock size={14} />}
                  {activeJob.status === 'completed'
                    ? '已完成'
                    : isJobFailed(activeJob.status)
                      ? '执行失败'
                      : activeJob.status === 'paused'
                        ? '已暂停'
                        : activeJob.status === 'client_rendering'
                          ? `本地压制中 ${activeJob.progress}%`
                          : activeJob.status === 'running'
                            ? `${isVideoRender ? '渲染中' : '执行中'} ${activeJob.progress}%`
                            : '排队中'}
                </span>
                {isAdmin && activeJob.username && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="text-xs text-slate-500">{activeJob.username}</span>
                  </>
                )}
                {isAiVideo && (activeJob.workerName || activeJob.executionTarget === 'pool') && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="text-xs text-slate-500 tabular-nums">
                      {activeJob.workerName
                        ? `${activeJob.workerName}${activeJob.executionTarget === 'pool' && activeJob.poolGroup ? ` / 号池 ${activeJob.poolGroup}` : ''}`
                        : `号池 ${activeJob.poolGroup || 'default'}`}
                    </span>
                  </>
                )}
              </div>

              {/* Prev / Next Album Controls + Close */}
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="text-xs text-slate-400 tabular-nums mr-1 hidden sm:inline">
                  {activeJobIndex + 1} / {navigableJobs.length}
                </span>
                <button
                  type="button"
                  disabled={activeJobIndex <= 0}
                  onClick={() => activeJobIndex > 0 && setActiveJobId(navigableJobs[activeJobIndex - 1].id)}
                  className="p-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition"
                  title="上一条 (←)"
                  aria-label="上一条"
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  type="button"
                  disabled={activeJobIndex >= navigableJobs.length - 1}
                  onClick={() =>
                    activeJobIndex < navigableJobs.length - 1 &&
                    setActiveJobId(navigableJobs[activeJobIndex + 1].id)
                  }
                  className="p-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition"
                  title="下一条 (→)"
                  aria-label="下一条"
                >
                  <ChevronRight size={16} />
                </button>
                <button
                  type="button"
                  onClick={() => setActiveJobId(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer transition ml-1"
                  aria-label="关闭详情"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto flex-1 space-y-5">
              {/* Live Progress Bar */}
              {(activeJob.status === 'running' || activeJob.status === 'client_rendering') && (
                <div className="space-y-1.5">
                  <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-blue-600 transition-all duration-300"
                      style={{ width: `${Math.max(0, Math.min(100, activeJob.progress || 0))}%` }}
                    />
                  </div>
                  {activeJob.statusMessage && (
                    <p className="text-xs text-blue-600">{activeJob.statusMessage}</p>
                  )}
                </div>
              )}

              {/* Failure / Status Message & Failover Chain */}
              {activeJob.status !== 'running' && activeJob.status !== 'client_rendering' && activeJob.statusMessage && (
                <div
                  className={`px-3.5 py-2.5 rounded-xl text-xs border ${
                    isJobFailed(activeJob.status)
                      ? 'bg-rose-50 border-rose-200 text-rose-700'
                      : 'bg-slate-50 border-slate-200 text-slate-600'
                  }`}
                >
                  {activeJob.statusMessage}
                </div>
              )}

              {isAiVideo &&
                Array.isArray(activeJob.failoverLog) &&
                activeJob.failoverLog.length > 0 &&
                (activeJob.failoverLog.length > 1 ||
                  activeJob.failoverLog.some((item) => item.status === 'failed')) && (
                  <div className="text-xs text-slate-600 flex flex-wrap items-center gap-1.5 tabular-nums">
                    <span className="font-semibold text-slate-500">故障切换链路：</span>
                    {activeJob.failoverLog.map((entry, idx) => (
                      <React.Fragment key={`${entry.workerId}-${entry.at}-${idx}`}>
                        {idx > 0 && <span className="text-slate-400">→</span>}
                        <span
                          className={
                            entry.status === 'completed'
                              ? 'text-emerald-700 font-semibold'
                              : 'text-amber-700 font-medium'
                          }
                        >
                          {entry.workerName}({entry.status === 'completed' ? '成功' : entry.reason || '异常'})
                        </span>
                      </React.Fragment>
                    ))}
                  </div>
                )}

              {/* Video Render Storyboard Details vs Standard Task Items */}
              {isVideoRender ? (() => {
                const { viewUrl, downloadUrl } = getVideoRenderOutputPaths(activeJob);
                const coverSrc = getCustomCoverSrc ? getCustomCoverSrc(activeJob) : '';
                const storyboards: any[] = Array.isArray(activeJob.data?.storyboards) ? activeJob.data.storyboards : [];
                return (
                  <div className="space-y-5">
                    <div className="flex flex-col sm:flex-row gap-5">
                      {/* 9:16 Video Preview Card */}
                      <div className="w-40 sm:w-44 shrink-0 space-y-2">
                        <div
                          onClick={() => activeJob.status === 'completed' && viewUrl && onViewVideo?.(viewUrl)}
                          className={`aspect-[9/16] rounded-xl border border-slate-200 overflow-hidden bg-slate-900 relative flex items-center justify-center ${
                            activeJob.status === 'completed' && viewUrl ? 'cursor-pointer group hover:border-blue-500 transition' : ''
                          }`}
                        >
                          {coverSrc ? (
                            <img
                              src={coverSrc}
                              alt="视频封面"
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <Film size={28} className="text-slate-500" />
                          )}
                          {activeJob.status === 'completed' && viewUrl && (
                            <div className="absolute inset-0 bg-black/25 group-hover:bg-black/10 transition flex items-center justify-center">
                              <PlayCircle size={38} className="text-white drop-shadow" />
                            </div>
                          )}
                        </div>
                        {activeJob.status === 'completed' && viewUrl && (
                          <div className="flex flex-col gap-1.5">
                            <button
                              type="button"
                              onClick={() => onViewVideo?.(viewUrl)}
                              className="w-full py-1.5 px-2.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition flex items-center justify-center gap-1 cursor-pointer"
                            >
                              <PlayCircle size={13} /> 预览视频
                            </button>
                            {downloadUrl && (
                              <a
                                href={downloadUrl}
                                download
                                className="w-full py-1.5 px-2.5 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 rounded-lg transition flex items-center justify-center gap-1"
                              >
                                <Download size={13} /> 下载视频
                              </a>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Metadata + Storyboard List */}
                      <div className="flex-1 min-w-0 space-y-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 tabular-nums">
                            <span>分镜 {storyboards.length}P</span>
                            {(() => {
                              const modalDur = formatVideoDurationSeconds(getJobVideoDurationSeconds(activeJob, true));
                              return modalDur ? (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>时长 {modalDur}</span>
                                </>
                              ) : null;
                            })()}
                            {activeJob.data?.bgm && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="inline-flex items-center gap-1">
                                  <Music size={12} /> {activeJob.data.bgm}
                                </span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span>ID: {activeJob.id.length > 11 ? activeJob.id.substring(11) : activeJob.id}</span>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            {onImportVideoRenderJob && (
                              <button
                                type="button"
                                onClick={() => {
                                  onImportVideoRenderJob(activeJob);
                                  setActiveJobId(null);
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition cursor-pointer whitespace-nowrap"
                              >
                                <Plus size={13} /> 导入任务
                              </button>
                            )}
                            {onBatch4GridImport && (
                              <button
                                type="button"
                                onClick={() => {
                                  setActiveJobId(null);
                                  onBatch4GridImport(activeJob);
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition cursor-pointer whitespace-nowrap"
                              >
                                <Grid size={13} /> 批量四宫格导入
                              </button>
                            )}
                          </div>
                        </div>

                        {activeJob.data?.xhsTitle && (
                          <div className="bg-slate-50 border border-slate-100 rounded-xl p-3 space-y-1">
                            <p className="text-sm font-semibold text-slate-800">{activeJob.data.xhsTitle}</p>
                            {activeJob.data?.xhsBody && (
                              <p className="text-xs text-slate-600 whitespace-pre-wrap leading-relaxed line-clamp-4">
                                {activeJob.data.xhsBody}
                              </p>
                            )}
                          </div>
                        )}

                        <div className="space-y-2">
                          <p className="text-xs font-medium text-slate-500">分镜详情 ({storyboards.length})</p>
                          {storyboards.length === 0 ? (
                            <p className="text-xs text-slate-400">暂无分镜信息</p>
                          ) : (
                            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                              {storyboards.map((sb: any, i: number) => (
                                <div key={i} className="p-2.5 bg-slate-50 rounded-xl border border-slate-100 flex items-start gap-2.5">
                                  {sb?.image && (
                                    <img
                                      src={
                                        sb.image.startsWith('/uploads/')
                                          ? sb.image.replace('/uploads/', '/api/thumbnails/uploads/')
                                          : sb.image.startsWith('/downloads/')
                                            ? sb.image.replace('/downloads/', '/api/thumbnails/downloads/')
                                            : sb.image
                                      }
                                      alt={`分镜 ${i + 1}`}
                                      referrerPolicy="no-referrer"
                                      onClick={() => onViewImage(sb.image)}
                                      className="w-10 h-14 object-cover rounded-md border border-slate-200 shrink-0 cursor-pointer hover:opacity-85 transition"
                                      loading="lazy"
                                    />
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <p className="text-xs font-medium text-slate-800 break-words">
                                      分镜 {i + 1}: {sb?.text || '无文字'}
                                    </p>
                                    <p className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
                                      动画 {sb?.animation || '无'} · 转场 {sb?.transition || '无'} · {sb?.duration || 0}s
                                    </p>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })() : (
              /* Task Items */
              <div className="divide-y divide-slate-200/80">
                {activeJob.tasks.map((t, idx) => {
                  const itemFiles: string[] =
                    Array.isArray(t.downloadedFiles) && t.downloadedFiles.length > 0
                      ? t.downloadedFiles
                      : activeJob.status === 'completed' && idx === 0 && Array.isArray(activeJob.resultFiles)
                        ? activeJob.resultFiles
                        : [];
                  const copyId = `${activeJob.id}_${idx}`;
                  const isTaskFlowImage = isAiVideo && isRecordTaskFlowImage(t);

                  return (
                    <div key={idx} className={idx > 0 ? 'pt-5 mt-5 space-y-3.5' : 'space-y-3.5'}>
                      {/* Task Header + Clean Unboxed Metadata + Actions */}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 tabular-nums">
                          <span className="font-semibold text-slate-800">任务 {idx + 1}</span>
                          {isAiVideo && isTaskFlowImage ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-indigo-700 font-medium">Flow 生图</span>
                              <span aria-hidden="true">·</span>
                              <span>{getFlowImageAspectRatio(t.aspectRatio)}</span>
                              <span aria-hidden="true">·</span>
                              <span>思考 {FLOW_IMAGE_THINKING_LABELS[getFlowImageThinkingLevel(t.thinkingLevel)]}</span>
                              <span aria-hidden="true">·</span>
                              <span>下载 {getFlowImageDownloadResolution(t.imageDownloadResolution)}</span>
                              <span aria-hidden="true">·</span>
                              <span>x{t.count || 1}</span>
                            </>
                          ) : isAiVideo ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{t.aspectRatio === '9:16' ? '竖屏 9:16' : '横屏 16:9'}</span>
                              <span aria-hidden="true">·</span>
                              <span>生成 {t.resolution || '720p'}</span>
                              <span aria-hidden="true">·</span>
                              <span>下载 {t.downloadResolution || DEFAULT_FLOW_DOWNLOAD_RESOLUTION}</span>
                              <span aria-hidden="true">·</span>
                              <span>
                                {typeof activeJob.videoDuration === 'number' && activeJob.videoDuration > 0
                                  ? `${Math.max(1, Math.round(activeJob.videoDuration))} 秒`
                                  : `${t.duration || 5} 秒`}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>循环 {t.count || 1} 次</span>
                            </>
                          ) : (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>循环 {t.count || 1} 次</span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              t.status === 'completed'
                                ? 'text-emerald-700 font-medium'
                                : t.status === 'failed'
                                  ? 'text-rose-600 font-medium'
                                  : 'text-slate-500'
                            }
                          >
                            {t.status === 'completed' ? '已完成' : t.status === 'failed' ? '失败' : '未执行'}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {t.prompt && (
                            <button
                              type="button"
                              onClick={() => copyPrompt(t.prompt, copyId)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg transition cursor-pointer whitespace-nowrap"
                            >
                              {copiedKey === copyId ? <Check size={13} className="text-emerald-600" /> : <Copy size={13} />}
                              {copiedKey === copyId ? '已复制' : '复制提示词'}
                            </button>
                          )}
                          {onSaveAsPrompt && t.prompt && (
                            <button
                              type="button"
                              onClick={() => {
                                const packedMedia: PromptMediaItem[] = [];
                                const seenUrls = new Set<string>();
                                const pushMedia = (item: PromptMediaItem) => {
                                  if (!item.url || seenUrls.has(item.url)) return;
                                  if (
                                    !item.url.startsWith('/downloads/') &&
                                    !item.url.startsWith('/uploads/')
                                  ) {
                                    return;
                                  }
                                  seenUrls.add(item.url);
                                  packedMedia.push(item);
                                };

                                itemFiles.forEach((f, fIdx) => {
                                  if (isAiVideo && !isTaskFlowImage && !isFlowImageFilename(f)) {
                                    const cleanVid = f.replace(/^downloads\/videos\//, '').replace(/^\/+/, '');
                                    pushMedia({
                                      id: `rec_vid_${Date.now()}_${fIdx}`,
                                      kind: 'video',
                                      url: `/downloads/videos/${cleanVid}`,
                                      thumbnailUrl: `/api/thumbnails/videos/${cleanVid.replace(/\.[^/.]+$/, '.jpg')}`,
                                      role: 'example',
                                    });
                                  } else {
                                    const cleanImg = f.replace(/^downloads\//, '').replace(/^\/+/, '');
                                    pushMedia({
                                      id: `rec_img_${Date.now()}_${fIdx}`,
                                      kind: 'image',
                                      url: `/downloads/${cleanImg}`,
                                      thumbnailUrl: `/api/thumbnails/downloads/${cleanImg}`,
                                      role: 'example',
                                    });
                                  }
                                });

                                (t.images || []).forEach((imgUrl, imgIdx) => {
                                  if (typeof imgUrl !== 'string') return;
                                  const normalized = imgUrl.startsWith('/')
                                    ? imgUrl
                                    : imgUrl.startsWith('uploads/') || imgUrl.startsWith('downloads/')
                                      ? `/${imgUrl}`
                                      : '';
                                  if (!normalized) return;
                                  pushMedia({
                                    id: `rec_ref_${Date.now()}_${imgIdx}`,
                                    kind: 'image',
                                    url: normalized,
                                    role: 'reference',
                                  });
                                });

                                onSaveAsPrompt({
                                  type: isAiVideo && !isTaskFlowImage ? 'ai_video' : 'image',
                                  prompt: t.prompt,
                                  media: packedMedia,
                                });
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-amber-700 bg-amber-50 hover:bg-amber-100 rounded-lg transition cursor-pointer whitespace-nowrap"
                            >
                              <BookMarked size={13} /> 存为提示词
                            </button>
                          )}
                          {onImportTask && (
                            <button
                              type="button"
                              onClick={() => {
                                onImportTask(t);
                                setActiveJobId(null);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition cursor-pointer whitespace-nowrap"
                            >
                              <Plus size={13} /> {importButtonLabel || '复用参数到创作栏'}
                            </button>
                          )}
                        </div>
                      </div>

                      {/* For non-AI-video (image tasks), keep prompt above outputs; for Flow studio, move outputs & ref images up and put prompt at the bottom */}
                      {!isAiVideo && (
                        <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-wrap break-words bg-slate-50 rounded-xl p-3.5 border border-slate-100">
                          {t.prompt || '（无提示词）'}
                        </p>
                      )}

                      {/* Flow Studio: Generated Images or Videos first so results are immediately visible */}
                      {isAiVideo && itemFiles.length > 0 && (
                        isTaskFlowImage ? (
                          <div>
                            <p className="text-xs font-medium text-emerald-700 mb-2">
                              生成的图片 ({itemFiles.length}) · 已自动存入本地图库
                            </p>
                            <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-3">
                              {itemFiles.map((img, i) => {
                                const cleanImg = img.replace(/^\/?downloads\//, '').replace(/^\/+/, '');
                                const fullImgUrl = `/downloads/${cleanImg}`;
                                const ratioVal = getFlowImageAspectRatio(t.aspectRatio);
                                const aspectClass =
                                  ratioVal === '16:9'
                                    ? 'aspect-video'
                                    : ratioVal === '4:3'
                                      ? 'aspect-[4/3]'
                                      : ratioVal === '1:1'
                                        ? 'aspect-square'
                                        : ratioVal === '3:4'
                                          ? 'aspect-[3/4]'
                                          : 'aspect-[9/16]';
                                return (
                                  <div key={i} className="space-y-1.5">
                                    <div
                                      onClick={() => onViewImage(fullImgUrl)}
                                      className={`${aspectClass} rounded-xl border border-slate-200 overflow-hidden hover:border-blue-500 transition cursor-pointer bg-slate-100`}
                                    >
                                      <img
                                        src={`/api/thumbnails/downloads/${cleanImg}?t=${galleryUpdateToken}`}
                                        alt={`成品图片 ${i + 1}`}
                                        referrerPolicy="no-referrer"
                                        className="w-full h-full object-cover"
                                        loading="lazy"
                                      />
                                    </div>
                                    <div className="flex flex-col gap-1">
                                      {onUseImageForVideo && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onUseImageForVideo(fullImgUrl);
                                            setActiveJobId(null);
                                          }}
                                          className="w-full py-1.5 px-2 text-xs font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded-lg transition flex items-center justify-center gap-1 cursor-pointer"
                                        >
                                          <Sparkles size={12} /> 一键转视频
                                        </button>
                                      )}
                                      <a
                                        href={fullImgUrl}
                                        download
                                        onClick={(e) => e.stopPropagation()}
                                        className="w-full py-1 px-2 text-[11px] font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg transition flex items-center justify-center gap-1"
                                      >
                                        <Download size={11} /> 下载原图
                                      </a>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        ) : (
                          <div>
                            <p className="text-xs font-medium text-emerald-700 mb-2">
                              生成的视频 ({itemFiles.length}) · 已自动存入本地视频库
                            </p>
                            <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-3">
                              {itemFiles.map((vid, i) => {
                                const cleanVid = vid.replace(/^downloads\/videos\//, '');
                                const thumbUrl = `/api/thumbnails/videos/${cleanVid.replace(/\.[^/.]+$/, '.jpg')}?t=${galleryUpdateToken}`;
                                const videoUrl = `/downloads/videos/${cleanVid}`;
                                return (
                                  <div key={i} className="space-y-1.5">
                                    <div
                                      onClick={() => onViewVideo?.(videoUrl)}
                                      className="aspect-[9/16] rounded-xl border border-slate-200 overflow-hidden hover:border-blue-500 transition relative group cursor-pointer bg-slate-900 flex items-center justify-center"
                                    >
                                      <img
                                        src={thumbUrl}
                                        alt={`视频 ${i + 1}`}
                                        referrerPolicy="no-referrer"
                                        className="w-full h-full object-cover opacity-90 group-hover:opacity-100 transition"
                                        loading="lazy"
                                        onError={(e) => {
                                          e.currentTarget.style.display = 'none';
                                        }}
                                      />
                                      <div className="absolute inset-0 bg-black/20 group-hover:bg-black/10 transition flex items-center justify-center">
                                        <PlayCircle className="text-white drop-shadow" size={34} />
                                      </div>
                                    </div>
                                    <a
                                      href={`/api/video/download-apple?videoPath=${encodeURIComponent(cleanVid)}`}
                                      download
                                      onClick={(e) => e.stopPropagation()}
                                      className="w-full py-1.5 px-2 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition flex items-center justify-center gap-1"
                                    >
                                      <Download size={12} /> 下载视频
                                    </a>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )
                      )}

                      {/* Reference Images */}
                      {Array.isArray(t.images) && t.images.length > 0 && (
                        <div>
                          <p className="text-xs font-medium text-slate-500 mb-2">参考图片 ({t.images.length})</p>
                          <div className="flex flex-wrap gap-2">
                            {t.images.map((img, i) => (
                              <img
                                key={i}
                                src={img.startsWith('/uploads/') ? img.replace('/uploads/', '/api/thumbnails/uploads/') : img}
                                alt={`参考图片 ${i + 1}`}
                                referrerPolicy="no-referrer"
                                onClick={() => onViewImage(img)}
                                className="w-16 h-16 object-cover rounded-lg border border-slate-200 cursor-pointer hover:opacity-85 transition"
                                loading="lazy"
                              />
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Non-AI-video Generated Images */}
                      {!isAiVideo && itemFiles.length > 0 && (
                        <div>
                          <p className="text-xs font-medium text-emerald-700 mb-2">
                            生成的图片 ({itemFiles.length})
                          </p>
                          <div className="grid grid-cols-3 sm:grid-cols-5 md:grid-cols-6 gap-2.5">
                            {itemFiles.map((img, i) => (
                              <div key={i} className="space-y-1">
                                <div
                                  onClick={() => onViewImage(`/downloads/${img}`)}
                                  className="aspect-[9/16] rounded-xl border border-slate-200 overflow-hidden hover:border-blue-500 transition cursor-pointer bg-slate-100"
                                >
                                  <img
                                    src={`/api/thumbnails/downloads/${img}?t=${galleryUpdateToken}`}
                                    alt={`成品图片 ${i + 1}`}
                                    referrerPolicy="no-referrer"
                                    className="w-full h-full object-cover"
                                    loading="lazy"
                                  />
                                </div>
                                <a
                                  href={`/downloads/${img}`}
                                  download
                                  onClick={(e) => e.stopPropagation()}
                                  className="w-full py-1 px-1.5 text-[11px] font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-md transition flex items-center justify-center gap-1"
                                >
                                  <Download size={11} /> 下载
                                </a>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* AI Video: Full Prompt placed cleanly at the bottom */}
                      {isAiVideo && (
                        <div>
                          <p className="text-xs font-medium text-slate-500 mb-1.5">提示词</p>
                          <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-wrap break-words bg-slate-50 rounded-xl p-3.5 border border-slate-100">
                            {t.prompt || '（无提示词）'}
                          </p>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2">
                {!disablePause && isJobActive(activeJob.status) && (
                  <button
                    type="button"
                    onClick={() => handleSingleModalAction('pause', activeJob)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-700 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded-lg transition cursor-pointer"
                  >
                    <PauseCircle size={14} /> 暂停任务
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleSingleModalAction('delete', activeJob)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-600 bg-white border border-rose-200 hover:bg-rose-50 rounded-lg transition cursor-pointer"
                >
                  <Trash2 size={14} /> 删除此记录
                </button>
              </div>
              <span className="text-[11px] text-slate-400 hidden sm:inline">
                按 ← / → 切换记录 · ESC 关闭
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
