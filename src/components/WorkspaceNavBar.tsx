import React, { useEffect, useRef, useState } from 'react';
import {
  BookMarked,
  ChevronDown,
  Chrome,
  Clapperboard,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Paintbrush,
  Send,
  Server,
  Settings,
  Sparkles,
  User,
  Users,
  Wifi,
} from 'lucide-react';

export type WorkspaceTab =
  | 'tasks'
  | 'video_tasks'
  | 'ai_video_tasks'
  | 'records'
  | 'video_records'
  | 'ai_video_records'
  | 'gallery'
  | 'video_gallery'
  | 'prompt_library'
  | 'users'
  | 'proxy'
  | 'workers'
  | 'xhs_notes';

type NavGroupKey = 'studio' | 'library';

interface NavMenuItem {
  tab: WorkspaceTab;
  label: string;
  desc: string;
  icon: React.ReactNode;
  iconBg: string;
  runningCount?: number;
}

interface WorkspaceNavBarProps {
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  isAdmin: boolean;
  cdpStatus: 'detecting' | 'ready' | 'launching' | 'failed' | 'not_running';
  cdpMessage: string;
  onCheckAndLaunchCDP: () => void;
  onOpenProfile: () => void;
  onOpenConfig: () => void;
  runningImageCount: number;
  runningVideoCount: number;
  runningAiVideoCount: number;
}

export const WorkspaceNavBar: React.FC<WorkspaceNavBarProps> = ({
  activeTab,
  onSelectTab,
  isAdmin,
  cdpStatus,
  cdpMessage,
  onCheckAndLaunchCDP,
  onOpenProfile,
  onOpenConfig,
  runningImageCount,
  runningVideoCount,
  runningAiVideoCount,
}) => {
  const [openGroup, setOpenGroup] = useState<NavGroupKey | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const openedByHoverRef = useRef<{ group: NavGroupKey | null; at: number }>({ group: null, at: 0 });
  const recentlyClosedRef = useRef<{ group: NavGroupKey | null; at: number }>({ group: null, at: 0 });

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const openGroupByHover = (group: NavGroupKey, isMoveEvent = false) => {
    clearCloseTimer();
    if (
      isMoveEvent &&
      recentlyClosedRef.current.group === group &&
      Date.now() - recentlyClosedRef.current.at < 320
    ) {
      return;
    }
    setOpenGroup((prev) => {
      if (prev !== group) {
        openedByHoverRef.current = { group, at: Date.now() };
      }
      return group;
    });
  };

  const handleGroupLeave = (group: NavGroupKey) => {
    if (recentlyClosedRef.current.group === group) {
      recentlyClosedRef.current = { group: null, at: 0 };
    }
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setOpenGroup((current) => (current === group ? null : current));
      closeTimerRef.current = null;
    }, 180);
  };

  const handleTriggerClick = (group: NavGroupKey) => {
    clearCloseTimer();
    if (
      openGroup === group &&
      openedByHoverRef.current.group === group &&
      Date.now() - openedByHoverRef.current.at < 450
    ) {
      return;
    }
    setOpenGroup((prev) => {
      if (prev === group) {
        recentlyClosedRef.current = { group, at: Date.now() };
        return null;
      }
      return group;
    });
  };

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (navRef.current && !navRef.current.contains(e.target as Node)) {
        clearCloseTimer();
        setOpenGroup(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        clearCloseTimer();
        setOpenGroup(null);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    window.addEventListener('keydown', handleEsc);
    return () => {
      clearCloseTimer();
      document.removeEventListener('mousedown', handleOutsideClick);
      window.removeEventListener('keydown', handleEsc);
    };
  }, []);

  const totalRunningCount = runningImageCount + runningVideoCount + runningAiVideoCount;

  const isStudioActive = [
    'tasks',
    'video_tasks',
    'ai_video_tasks',
    'records',
    'video_records',
    'ai_video_records',
  ].includes(activeTab);
  const isLibraryActive = ['gallery', 'video_gallery', 'prompt_library'].includes(activeTab);
  const isXhsActive = activeTab === 'xhs_notes';

  const activeStudioLabel =
    activeTab === 'tasks' || activeTab === 'records'
      ? 'AI生图'
      : activeTab === 'video_tasks' || activeTab === 'video_records'
        ? '分镜视频'
        : activeTab === 'ai_video_tasks' || activeTab === 'ai_video_records'
          ? 'Flow 创作'
          : null;

  const activeLibraryLabel =
    activeTab === 'gallery'
      ? '图库'
      : activeTab === 'video_gallery'
        ? '视频库'
        : activeTab === 'prompt_library'
          ? '提示词库'
          : null;

  const studioItems: NavMenuItem[] = [
    {
      tab: 'tasks',
      label: 'AI 生图工作台',
      desc: '创作生图与实时成品画廊同屏联动',
      icon: runningImageCount > 0 ? <Loader2 size={16} className="animate-spin" /> : <ImageIcon size={16} />,
      iconBg: 'bg-blue-50 text-blue-600 group-hover/item:bg-blue-600 group-hover/item:text-white',
      runningCount: runningImageCount,
    },
    {
      tab: 'ai_video_tasks',
      label: 'Flow 创作工作台',
      desc: 'Google Flow 生图与视频一体化创作流',
      icon: runningAiVideoCount > 0 ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />,
      iconBg: 'bg-indigo-50 text-indigo-600 group-hover/item:bg-indigo-600 group-hover/item:text-white',
      runningCount: runningAiVideoCount,
    },
    {
      tab: 'video_tasks',
      label: '分镜视频工作台',
      desc: '分镜排版配乐与右侧渲染队列抽屉',
      icon: runningVideoCount > 0 ? <Loader2 size={16} className="animate-spin" /> : <Clapperboard size={16} />,
      iconBg: 'bg-sky-50 text-sky-600 group-hover/item:bg-sky-600 group-hover/item:text-white',
      runningCount: runningVideoCount,
    },
  ];

  const libraryItems: NavMenuItem[] = [
    {
      tab: 'gallery',
      label: '图库',
      desc: '管理已生成与上传的图片素材',
      icon: <ImageIcon size={16} />,
      iconBg: 'bg-amber-50 text-amber-600 group-hover/item:bg-amber-500 group-hover/item:text-white',
    },
    {
      tab: 'video_gallery',
      label: '视频库',
      desc: '成品视频裁剪、配乐与归档',
      icon: <Film size={16} />,
      iconBg: 'bg-orange-50 text-orange-600 group-hover/item:bg-orange-500 group-hover/item:text-white',
    },
    {
      tab: 'prompt_library',
      label: '提示词库',
      desc: '图文视频示例词库与系统默认库',
      icon: <BookMarked size={16} />,
      iconBg: 'bg-amber-50 text-amber-700 group-hover/item:bg-amber-600 group-hover/item:text-white',
    },
  ];

  const handlePickTab = (tab: WorkspaceTab, fromGroup?: NavGroupKey) => {
    clearCloseTimer();
    if (fromGroup) {
      recentlyClosedRef.current = { group: fromGroup, at: Date.now() };
    }
    setOpenGroup(null);
    onSelectTab(tab);
  };

  const renderFloatingCard = (
    groupKey: NavGroupKey,
    items: NavMenuItem[],
    accentRing: string,
    activeItemClass: string,
    alignRightOnSmall?: boolean
  ) => {
    const isOpen = openGroup === groupKey;
    return (
      <div
        onMouseEnter={() => openGroupByHover(groupKey)}
        className={`absolute top-full pt-2 z-50 w-[280px] sm:w-[304px] transition-all duration-150 ease-out origin-top ${
          alignRightOnSmall ? 'right-0 sm:left-0 sm:right-auto' : 'left-0'
        } ${
          isOpen
            ? 'opacity-100 translate-y-0 scale-100 pointer-events-auto'
            : 'opacity-0 -translate-y-1.5 scale-[0.98] pointer-events-none'
        }`}
      >
        <div
          className={`bg-white/98 backdrop-blur-md rounded-2xl border border-slate-200/90 shadow-xl shadow-slate-900/10 p-2 space-y-1 ${accentRing}`}
        >
          {items.map((item) => {
            const isActive =
              activeTab === item.tab ||
              (item.tab === 'tasks' && activeTab === 'records') ||
              (item.tab === 'ai_video_tasks' && activeTab === 'ai_video_records') ||
              (item.tab === 'video_tasks' && activeTab === 'video_records');
            return (
              <button
                key={item.tab}
                type="button"
                onClick={() => handlePickTab(item.tab, groupKey)}
                className={`group/item w-full flex items-center gap-3 p-2.5 rounded-xl text-left transition-all duration-150 cursor-pointer ${
                  isActive
                    ? activeItemClass
                    : 'hover:bg-slate-50 text-slate-800'
                }`}
              >
                <span
                  className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 transition-all duration-150 group-hover/item:scale-105 ${
                    isActive ? 'bg-white/20 text-white' : item.iconBg
                  }`}
                >
                  {item.icon}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`text-sm font-semibold truncate ${
                        isActive ? 'text-white' : 'text-slate-900'
                      }`}
                    >
                      {item.label}
                    </span>
                    {typeof item.runningCount === 'number' && item.runningCount > 0 && (
                      <span
                        className={`text-xs font-bold tabular-nums shrink-0 ${
                          isActive ? 'text-blue-100' : 'text-blue-600'
                        }`}
                      >
                        运行中 {item.runningCount}
                      </span>
                    )}
                  </div>
                  <p
                    className={`text-xs truncate mt-0.5 ${
                      isActive ? 'text-white/80' : 'text-slate-500'
                    }`}
                  >
                    {item.desc}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div className="mb-5 space-y-2.5">
      {/* Row 1: Quiet Auxiliary Utility Bar (Admin shortcuts + CDP + Settings) */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          {isAdmin && (
            <>
              <span className="text-[11px] font-medium text-slate-400 mr-1 hidden sm:inline">管理</span>
              <button
                type="button"
                onClick={() => handlePickTab('users')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium transition cursor-pointer whitespace-nowrap ${
                  activeTab === 'users'
                    ? 'bg-slate-900 text-white shadow-sm'
                    : 'text-slate-500 hover:text-slate-900 hover:bg-slate-200/70'
                }`}
              >
                <Users size={13} />
                用户管理
              </button>
              <button
                type="button"
                onClick={() => handlePickTab('workers')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium transition cursor-pointer whitespace-nowrap ${
                  activeTab === 'workers'
                    ? 'bg-slate-900 text-white shadow-sm'
                    : 'text-slate-500 hover:text-slate-900 hover:bg-slate-200/70'
                }`}
              >
                <Server size={13} />
                号池监控
              </button>
              <button
                type="button"
                onClick={() => handlePickTab('proxy')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium transition cursor-pointer whitespace-nowrap ${
                  activeTab === 'proxy'
                    ? 'bg-slate-900 text-white shadow-sm'
                    : 'text-slate-500 hover:text-slate-900 hover:bg-slate-200/70'
                }`}
              >
                <Wifi size={13} />
                远程加速
              </button>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 ml-auto">
          <button
            type="button"
            onClick={onCheckAndLaunchCDP}
            disabled={cdpStatus === 'detecting' || cdpStatus === 'launching'}
            className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap border ${
              cdpStatus === 'ready'
                ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border-emerald-200'
                : cdpStatus === 'detecting' || cdpStatus === 'launching'
                  ? 'bg-amber-50 text-amber-700 border-amber-200'
                  : 'bg-rose-50 text-rose-600 hover:bg-rose-100 border-rose-200'
            }`}
            title={cdpMessage}
          >
            <Chrome
              size={13}
              className={cdpStatus === 'detecting' || cdpStatus === 'launching' ? 'animate-spin' : ''}
            />
            <span className="hidden md:inline">
              {cdpStatus === 'ready' && 'Chrome调试 (CDP) 就绪'}
              {(cdpStatus === 'detecting' || cdpStatus === 'launching') && '唤醒 Chrome 中...'}
              {(cdpStatus === 'failed' || cdpStatus === 'not_running') && 'CDP 未就绪 (点击配置)'}
            </span>
            <span className="inline md:hidden">
              {cdpStatus === 'ready' ? 'CDP就绪' : 'CDP自检'}
            </span>
          </button>

          <button
            type="button"
            onClick={onOpenProfile}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 transition font-medium cursor-pointer whitespace-nowrap"
            title="个人设置"
          >
            <User size={14} />
            <span className="hidden sm:inline">个人设置</span>
          </button>

          {isAdmin && (
            <button
              type="button"
              onClick={onOpenConfig}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 transition font-medium cursor-pointer whitespace-nowrap"
              title="系统设置"
            >
              <Settings size={14} />
              <span className="hidden sm:inline">系统设置</span>
            </button>
          )}
        </div>
      </div>

      {/* Row 2: Unified Studio Navigation (No separate Records group) */}
      <nav
        ref={navRef}
        aria-label="核心工作区导航"
        className="relative bg-white border border-slate-200/90 rounded-2xl p-1.5 shadow-sm flex flex-wrap sm:flex-nowrap items-center gap-1.5"
      >
        {/* Group 1: 创作工作台 (Unified Creation + Live Output Stream) */}
        <div
          className="relative"
          onMouseEnter={() => openGroupByHover('studio')}
          onMouseLeave={() => handleGroupLeave('studio')}
        >
          <button
            type="button"
            aria-expanded={openGroup === 'studio'}
            onMouseEnter={() => openGroupByHover('studio')}
            onMouseMove={() => openGroupByHover('studio', true)}
            onClick={() => handleTriggerClick('studio')}
            className={`group inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              isStudioActive
                ? 'bg-blue-600 text-white shadow-sm'
                : openGroup === 'studio'
                  ? 'bg-blue-50 text-blue-700'
                  : 'text-slate-700 hover:bg-blue-50/70 hover:text-blue-700'
            }`}
          >
            {totalRunningCount > 0 ? (
              <Loader2
                size={15}
                className={`animate-spin ${isStudioActive ? 'text-white' : 'text-blue-600'}`}
              />
            ) : (
              <Paintbrush
                size={15}
                className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:scale-110 ${
                  isStudioActive ? 'text-white' : 'text-blue-500'
                }`}
              />
            )}
            <span>创作工作台</span>
            {activeStudioLabel && (
              <span className="text-xs font-medium opacity-85 hidden sm:inline">
                · {activeStudioLabel}
              </span>
            )}
            {totalRunningCount > 0 && (
              <span
                className={`text-xs font-bold tabular-nums ${
                  isStudioActive ? 'text-blue-100' : 'text-blue-600'
                }`}
              >
                {totalRunningCount}
              </span>
            )}
            <ChevronDown
              size={14}
              className={`transition-transform duration-150 opacity-75 ${
                openGroup === 'studio' ? 'rotate-180' : ''
              }`}
            />
          </button>

          {renderFloatingCard(
            'studio',
            studioItems,
            'ring-1 ring-blue-500/10',
            'bg-blue-600 text-white shadow-sm'
          )}
        </div>

        {/* Group 2: 素材库 (Warm Amber) */}
        <div
          className="relative"
          onMouseEnter={() => openGroupByHover('library')}
          onMouseLeave={() => handleGroupLeave('library')}
        >
          <button
            type="button"
            aria-expanded={openGroup === 'library'}
            onMouseEnter={() => openGroupByHover('library')}
            onMouseMove={() => openGroupByHover('library', true)}
            onClick={() => handleTriggerClick('library')}
            className={`group inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              isLibraryActive
                ? 'bg-amber-600 text-white shadow-sm'
                : openGroup === 'library'
                  ? 'bg-amber-50 text-amber-700'
                  : 'text-slate-700 hover:bg-amber-50/80 hover:text-amber-700'
            }`}
          >
            <FolderOpen
              size={15}
              className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:scale-110 ${
                isLibraryActive ? 'text-white' : 'text-amber-500'
              }`}
            />
            <span>素材库</span>
            {activeLibraryLabel && (
              <span className="text-xs font-medium opacity-85 hidden sm:inline">
                · {activeLibraryLabel}
              </span>
            )}
            <ChevronDown
              size={14}
              className={`transition-transform duration-150 opacity-75 ${
                openGroup === 'library' ? 'rotate-180' : ''
              }`}
            />
          </button>

          {renderFloatingCard(
            'library',
            libraryItems,
            'ring-1 ring-amber-500/10',
            'bg-amber-600 text-white shadow-sm',
            true
          )}
        </div>

        {/* Group 3: 小红书发布 (Brand Crimson Direct CTA, pushed cleanly to right) */}
        <button
          type="button"
          onMouseEnter={() => {
            clearCloseTimer();
            setOpenGroup(null);
          }}
          onClick={() => handlePickTab('xhs_notes')}
          className={`group sm:ml-auto inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-bold transition-all duration-150 cursor-pointer whitespace-nowrap shrink-0 border ${
            isXhsActive
              ? 'bg-rose-600 text-white border-rose-600 shadow-sm'
              : 'bg-rose-50 text-rose-600 border-rose-200/90 hover:bg-rose-100 hover:border-rose-300'
          }`}
        >
          <Send
            size={14}
            className={`transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:scale-110 ${
              isXhsActive ? 'text-white' : 'text-rose-500'
            }`}
          />
          <span>小红书发布</span>
        </button>
      </nav>
    </div>
  );
};
