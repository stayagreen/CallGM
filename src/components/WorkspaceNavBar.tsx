import React, { useEffect, useRef, useState } from 'react';
import {
  BookMarked,
  ChevronDown,
  Chrome,
  Clapperboard,
  Film,
  FolderOpen,
  History,
  Image as ImageIcon,
  Loader2,
  Paintbrush,
  PlayCircle,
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

type NavGroupKey = 'creation' | 'records' | 'library';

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
    // If hover just opened this exact group a moment ago, keep it open instead of closing on reflexive click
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

  const isCreationActive = ['tasks', 'video_tasks', 'ai_video_tasks'].includes(activeTab);
  const isRecordsActive = ['records', 'video_records', 'ai_video_records'].includes(activeTab);
  const isLibraryActive = ['gallery', 'video_gallery', 'prompt_library'].includes(activeTab);
  const isXhsActive = activeTab === 'xhs_notes';

  const activeCreationLabel =
    activeTab === 'tasks'
      ? '生图'
      : activeTab === 'video_tasks'
        ? '视频'
        : activeTab === 'ai_video_tasks'
          ? 'AI视频'
          : null;

  const activeRecordsLabel =
    activeTab === 'records'
      ? '生图'
      : activeTab === 'video_records'
        ? '视频'
        : activeTab === 'ai_video_records'
          ? 'AI视频'
          : null;

  const activeLibraryLabel =
    activeTab === 'gallery'
      ? '图库'
      : activeTab === 'video_gallery'
        ? '视频库'
        : activeTab === 'prompt_library'
          ? '提示词库'
          : null;

  const creationItems: NavMenuItem[] = [
    {
      tab: 'tasks',
      label: '生图任务',
      desc: '提示词与垫图批量生成图片',
      icon: <ImageIcon size={16} />,
      iconBg: 'bg-blue-50 text-blue-600 group-hover/item:bg-blue-600 group-hover/item:text-white',
    },
    {
      tab: 'video_tasks',
      label: '视频任务',
      desc: '分镜排版与配乐合成渲染',
      icon: <Clapperboard size={16} />,
      iconBg: 'bg-sky-50 text-sky-600 group-hover/item:bg-sky-600 group-hover/item:text-white',
    },
    {
      tab: 'ai_video_tasks',
      label: 'AI视频任务',
      desc: 'Google Flow 竖屏视频生成',
      icon: <Sparkles size={16} />,
      iconBg: 'bg-indigo-50 text-indigo-600 group-hover/item:bg-indigo-600 group-hover/item:text-white',
    },
  ];

  const recordItems: NavMenuItem[] = [
    {
      tab: 'records',
      label: '生图记录',
      desc: '生图任务进度与成品记录',
      icon: runningImageCount > 0 ? <Loader2 size={16} className="animate-spin" /> : <History size={16} />,
      iconBg: 'bg-teal-50 text-teal-600 group-hover/item:bg-teal-600 group-hover/item:text-white',
      runningCount: runningImageCount,
    },
    {
      tab: 'video_records',
      label: '视频记录',
      desc: '分镜合成渲染历史与下载',
      icon: runningVideoCount > 0 ? <Loader2 size={16} className="animate-spin" /> : <Film size={16} />,
      iconBg: 'bg-cyan-50 text-cyan-600 group-hover/item:bg-cyan-600 group-hover/item:text-white',
      runningCount: runningVideoCount,
    },
    {
      tab: 'ai_video_records',
      label: 'AI视频记录',
      desc: 'AI 视频生成状态与成片回看',
      icon: runningAiVideoCount > 0 ? <Loader2 size={16} className="animate-spin" /> : <PlayCircle size={16} />,
      iconBg: 'bg-emerald-50 text-emerald-600 group-hover/item:bg-emerald-600 group-hover/item:text-white',
      runningCount: runningAiVideoCount,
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
        className={`absolute top-full pt-2 z-50 w-[276px] sm:w-[296px] transition-all duration-150 ease-out origin-top ${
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
            const isActive = activeTab === item.tab;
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
                          isActive ? 'text-teal-100' : 'text-teal-600'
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

      {/* Row 2: Zero-Scrollbar 4-Group Hover-Card Workspace Navigation */}
      <nav
        ref={navRef}
        aria-label="核心工作区导航"
        className="relative bg-white border border-slate-200/90 rounded-2xl p-1.5 shadow-sm flex flex-wrap sm:flex-nowrap items-center gap-1.5"
      >
        {/* Group 1: 创作任务 (Blue / Indigo) */}
        <div
          className="relative"
          onMouseEnter={() => openGroupByHover('creation')}
          onMouseLeave={() => handleGroupLeave('creation')}
        >
          <button
            type="button"
            aria-expanded={openGroup === 'creation'}
            onMouseEnter={() => openGroupByHover('creation')}
            onMouseMove={() => openGroupByHover('creation', true)}
            onClick={() => handleTriggerClick('creation')}
            className={`group inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              isCreationActive
                ? 'bg-blue-600 text-white shadow-sm'
                : openGroup === 'creation'
                  ? 'bg-blue-50 text-blue-700'
                  : 'text-slate-700 hover:bg-blue-50/70 hover:text-blue-700'
            }`}
          >
            <Paintbrush
              size={15}
              className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:scale-110 ${
                isCreationActive ? 'text-white' : 'text-blue-500'
              }`}
            />
            <span>创作任务</span>
            {activeCreationLabel && (
              <span className="text-xs font-medium opacity-85 hidden sm:inline">
                · {activeCreationLabel}
              </span>
            )}
            <ChevronDown
              size={14}
              className={`transition-transform duration-150 opacity-75 ${
                openGroup === 'creation' ? 'rotate-180' : ''
              }`}
            />
          </button>

          {renderFloatingCard(
            'creation',
            creationItems,
            'ring-1 ring-blue-500/10',
            'bg-blue-600 text-white shadow-sm'
          )}
        </div>

        {/* Group 2: 任务记录 (Teal / Emerald with live running count) */}
        <div
          className="relative"
          onMouseEnter={() => openGroupByHover('records')}
          onMouseLeave={() => handleGroupLeave('records')}
        >
          <button
            type="button"
            aria-expanded={openGroup === 'records'}
            onMouseEnter={() => openGroupByHover('records')}
            onMouseMove={() => openGroupByHover('records', true)}
            onClick={() => handleTriggerClick('records')}
            className={`group inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              isRecordsActive
                ? 'bg-teal-600 text-white shadow-sm'
                : openGroup === 'records'
                  ? 'bg-teal-50 text-teal-700'
                  : 'text-slate-700 hover:bg-teal-50/70 hover:text-teal-700'
            }`}
          >
            {totalRunningCount > 0 ? (
              <Loader2
                size={15}
                className={`animate-spin ${isRecordsActive ? 'text-white' : 'text-teal-600'}`}
              />
            ) : (
              <History
                size={15}
                className={`transition-transform duration-150 group-hover:-rotate-12 group-hover:scale-110 ${
                  isRecordsActive ? 'text-white' : 'text-teal-500'
                }`}
              />
            )}
            <span>任务记录</span>
            {activeRecordsLabel && (
              <span className="text-xs font-medium opacity-85 hidden sm:inline">
                · {activeRecordsLabel}
              </span>
            )}
            {totalRunningCount > 0 && (
              <span
                className={`text-xs font-bold tabular-nums ${
                  isRecordsActive ? 'text-teal-100' : 'text-teal-600'
                }`}
              >
                {totalRunningCount}
              </span>
            )}
            <ChevronDown
              size={14}
              className={`transition-transform duration-150 opacity-75 ${
                openGroup === 'records' ? 'rotate-180' : ''
              }`}
            />
          </button>

          {renderFloatingCard(
            'records',
            recordItems,
            'ring-1 ring-teal-500/10',
            'bg-teal-600 text-white shadow-sm'
          )}
        </div>

        {/* Group 3: 素材库 (Warm Amber) */}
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

        {/* Group 4: 小红书发布 (Brand Crimson Direct CTA, pushed cleanly to right) */}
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
