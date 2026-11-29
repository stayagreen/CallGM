import React from 'react';
import {
  BookMarked,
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
  const isCreationActive = ['tasks', 'video_tasks', 'ai_video_tasks'].includes(activeTab);
  const isRecordsActive = ['records', 'video_records', 'ai_video_records'].includes(activeTab);
  const isLibraryActive = ['gallery', 'video_gallery', 'prompt_library'].includes(activeTab);
  const isXhsActive = activeTab === 'xhs_notes';

  return (
    <div className="mb-5 space-y-2.5">
      {/* Row 1: Quiet Auxiliary Utility Bar (Admin shortcuts + CDP + Settings, never wraps awkwardly) */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          {isAdmin && (
            <>
              <span className="text-[11px] font-medium text-slate-400 mr-1 hidden sm:inline">管理</span>
              <button
                type="button"
                onClick={() => onSelectTab('users')}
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
                onClick={() => onSelectTab('workers')}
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
                onClick={() => onSelectTab('proxy')}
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

      {/* Row 2: Visual 4-Group Direct Workspace Bar (Zero dropdowns, 1-click direct access) */}
      <nav
        aria-label="核心工作区导航"
        className="bg-white border border-slate-200/90 rounded-2xl p-1.5 shadow-sm flex flex-wrap lg:flex-nowrap items-center gap-1.5 overflow-x-auto"
      >
        {/* Group 1: 创作任务 (Blue / Indigo) */}
        <div
          className={`flex items-center gap-1 p-1 rounded-xl transition-colors shrink-0 ${
            isCreationActive ? 'bg-blue-50/80' : 'bg-slate-50/80'
          }`}
        >
          <span className="hidden xl:inline-flex items-center gap-1 px-1.5 text-[11px] font-semibold text-blue-600/80 select-none whitespace-nowrap">
            <Paintbrush size={12} />
            创作
          </span>
          <button
            type="button"
            onClick={() => onSelectTab('tasks')}
            className={`group inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              activeTab === 'tasks'
                ? 'bg-blue-600 text-white shadow-sm'
                : 'text-slate-700 hover:bg-white hover:text-blue-600 hover:shadow-xs'
            }`}
          >
            <ImageIcon
              size={14}
              className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:scale-110 ${
                activeTab === 'tasks' ? 'text-white' : 'text-blue-500'
              }`}
            />
            <span>生图任务</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('video_tasks')}
            className={`group inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              activeTab === 'video_tasks'
                ? 'bg-blue-600 text-white shadow-sm'
                : 'text-slate-700 hover:bg-white hover:text-blue-600 hover:shadow-xs'
            }`}
          >
            <Clapperboard
              size={14}
              className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:scale-110 ${
                activeTab === 'video_tasks' ? 'text-white' : 'text-sky-500'
              }`}
            />
            <span>视频任务</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('ai_video_tasks')}
            className={`group inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              activeTab === 'ai_video_tasks'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-700 hover:bg-white hover:text-indigo-600 hover:shadow-xs'
            }`}
          >
            <Sparkles
              size={14}
              className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:rotate-12 group-hover:scale-110 ${
                activeTab === 'ai_video_tasks' ? 'text-white' : 'text-indigo-500'
              }`}
            />
            <span>AI视频</span>
          </button>
        </div>

        <div className="hidden lg:block w-px h-6 bg-slate-200/80 shrink-0" aria-hidden="true" />

        {/* Group 2: 任务记录 (Teal / Emerald with live running counters & spin animation) */}
        <div
          className={`flex items-center gap-1 p-1 rounded-xl transition-colors shrink-0 ${
            isRecordsActive ? 'bg-teal-50/80' : 'bg-slate-50/80'
          }`}
        >
          <span className="hidden xl:inline-flex items-center gap-1 px-1.5 text-[11px] font-semibold text-teal-700/80 select-none whitespace-nowrap">
            <History size={12} />
            记录
          </span>
          <button
            type="button"
            onClick={() => onSelectTab('records')}
            className={`group inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              activeTab === 'records'
                ? 'bg-teal-600 text-white shadow-sm'
                : 'text-slate-700 hover:bg-white hover:text-teal-700 hover:shadow-xs'
            }`}
          >
            {runningImageCount > 0 ? (
              <Loader2
                size={14}
                className={`animate-spin ${activeTab === 'records' ? 'text-white' : 'text-teal-600'}`}
              />
            ) : (
              <History
                size={14}
                className={`transition-transform duration-150 group-hover:-rotate-12 group-hover:scale-110 ${
                  activeTab === 'records' ? 'text-white' : 'text-teal-500'
                }`}
              />
            )}
            <span>生图记录</span>
            {runningImageCount > 0 && (
              <span
                className={`text-[11px] font-bold tabular-nums ${
                  activeTab === 'records' ? 'text-teal-100' : 'text-teal-600'
                }`}
              >
                {runningImageCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('video_records')}
            className={`group inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              activeTab === 'video_records'
                ? 'bg-teal-600 text-white shadow-sm'
                : 'text-slate-700 hover:bg-white hover:text-teal-700 hover:shadow-xs'
            }`}
          >
            {runningVideoCount > 0 ? (
              <Loader2
                size={14}
                className={`animate-spin ${activeTab === 'video_records' ? 'text-white' : 'text-teal-600'}`}
              />
            ) : (
              <Film
                size={14}
                className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:scale-110 ${
                  activeTab === 'video_records' ? 'text-white' : 'text-cyan-600'
                }`}
              />
            )}
            <span>视频记录</span>
            {runningVideoCount > 0 && (
              <span
                className={`text-[11px] font-bold tabular-nums ${
                  activeTab === 'video_records' ? 'text-teal-100' : 'text-teal-600'
                }`}
              >
                {runningVideoCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('ai_video_records')}
            className={`group inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              activeTab === 'ai_video_records'
                ? 'bg-teal-600 text-white shadow-sm'
                : 'text-slate-700 hover:bg-white hover:text-teal-700 hover:shadow-xs'
            }`}
          >
            {runningAiVideoCount > 0 ? (
              <Loader2
                size={14}
                className={`animate-spin ${activeTab === 'ai_video_records' ? 'text-white' : 'text-teal-600'}`}
              />
            ) : (
              <PlayCircle
                size={14}
                className={`transition-transform duration-150 group-hover:scale-110 ${
                  activeTab === 'ai_video_records' ? 'text-white' : 'text-emerald-600'
                }`}
              />
            )}
            <span>AI视频记录</span>
            {runningAiVideoCount > 0 && (
              <span
                className={`text-[11px] font-bold tabular-nums ${
                  activeTab === 'ai_video_records' ? 'text-teal-100' : 'text-teal-600'
                }`}
              >
                {runningAiVideoCount}
              </span>
            )}
          </button>
        </div>

        <div className="hidden lg:block w-px h-6 bg-slate-200/80 shrink-0" aria-hidden="true" />

        {/* Group 3: 素材库 (Warm Amber) */}
        <div
          className={`flex items-center gap-1 p-1 rounded-xl transition-colors shrink-0 ${
            isLibraryActive ? 'bg-amber-50/90' : 'bg-slate-50/80'
          }`}
        >
          <span className="hidden xl:inline-flex items-center gap-1 px-1.5 text-[11px] font-semibold text-amber-700/80 select-none whitespace-nowrap">
            <FolderOpen size={12} />
            素材
          </span>
          <button
            type="button"
            onClick={() => onSelectTab('gallery')}
            className={`group inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              activeTab === 'gallery'
                ? 'bg-amber-500 text-white shadow-sm'
                : 'text-slate-700 hover:bg-white hover:text-amber-600 hover:shadow-xs'
            }`}
          >
            <ImageIcon
              size={14}
              className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:scale-110 ${
                activeTab === 'gallery' ? 'text-white' : 'text-amber-500'
              }`}
            />
            <span>图库</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('video_gallery')}
            className={`group inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              activeTab === 'video_gallery'
                ? 'bg-amber-500 text-white shadow-sm'
                : 'text-slate-700 hover:bg-white hover:text-amber-600 hover:shadow-xs'
            }`}
          >
            <Film
              size={14}
              className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:scale-110 ${
                activeTab === 'video_gallery' ? 'text-white' : 'text-orange-500'
              }`}
            />
            <span>视频库</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('prompt_library')}
            className={`group inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 cursor-pointer whitespace-nowrap ${
              activeTab === 'prompt_library'
                ? 'bg-amber-600 text-white shadow-sm'
                : 'text-slate-700 hover:bg-white hover:text-amber-700 hover:shadow-xs'
            }`}
          >
            <BookMarked
              size={14}
              className={`transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:scale-110 ${
                activeTab === 'prompt_library' ? 'text-white' : 'text-amber-600'
              }`}
            />
            <span>提示词库</span>
          </button>
        </div>

        {/* Group 4: 小红书发布 (Brand Crimson Direct CTA, pushed cleanly to right) */}
        <button
          type="button"
          onClick={() => onSelectTab('xhs_notes')}
          className={`group lg:ml-auto inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold transition-all duration-150 cursor-pointer whitespace-nowrap shrink-0 border ${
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
