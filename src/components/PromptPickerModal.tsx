import React, { useEffect, useMemo, useState } from 'react';
import {
  BookMarked,
  Film,
  Image as ImageIcon,
  PlayCircle,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  resolvePromptMediaThumbnail,
  type PromptTemplate,
  type PromptTemplateType,
} from '../types/promptLibrary';

interface PromptPickerModalProps {
  isOpen: boolean;
  targetType: PromptTemplateType;
  templates: PromptTemplate[];
  onClose: () => void;
  onSelectPrompt: (template: PromptTemplate, includeReferenceImages: boolean) => void;
  onOpenLibrary: () => void;
}

const PickerCardMedia: React.FC<{ template: PromptTemplate }> = ({ template }) => {
  const cover = template.media[0];
  const [thumbFailed, setThumbFailed] = useState(false);

  if (!cover) {
    return (
      <div className="w-full h-full p-3 flex flex-col justify-between bg-gradient-to-br from-slate-50 via-white to-amber-50/60">
        <div className="text-[11px] font-medium text-slate-400">
          {template.type === 'ai_video' ? 'AI视频提示词' : '生图提示词'}
        </div>
        <p className="text-xs leading-relaxed text-slate-600 line-clamp-6 whitespace-pre-wrap break-words">
          {template.prompt}
        </p>
        <div className="text-[11px] text-slate-400">纯文字模板</div>
      </div>
    );
  }

  const thumb = resolvePromptMediaThumbnail(cover);

  if (cover.kind === 'video') {
    return (
      <div className="relative w-full h-full bg-slate-950">
        {thumb && !thumbFailed ? (
          <img
            src={thumb}
            alt={template.name}
            referrerPolicy="no-referrer"
            loading="lazy"
            className="w-full h-full object-cover opacity-90 group-hover:opacity-100 transition"
            onError={() => setThumbFailed(true)}
          />
        ) : (
          <video
            src={cover.url}
            muted
            loop
            playsInline
            preload="metadata"
            onMouseEnter={(e) => {
              e.currentTarget.play().catch(() => {});
            }}
            onMouseLeave={(e) => {
              e.currentTarget.pause();
              e.currentTarget.currentTime = 0;
            }}
            className="w-full h-full object-cover"
          />
        )}
        <span className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <PlayCircle size={30} className="text-white/90 drop-shadow" />
        </span>
      </div>
    );
  }

  return (
    <div className="relative w-full h-full bg-slate-100">
      <img
        src={thumb || cover.url}
        alt={template.name}
        referrerPolicy="no-referrer"
        loading="lazy"
        className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
      />
    </div>
  );
};

export const PromptPickerModal: React.FC<PromptPickerModalProps> = ({
  isOpen,
  targetType,
  templates,
  onClose,
  onSelectPrompt,
  onOpenLibrary,
}) => {
  const [scopeFilter, setScopeFilter] = useState<'all' | 'personal' | 'system'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setSearchQuery('');
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  const typedTemplates = useMemo(
    () => templates.filter((t) => t.type === targetType),
    [templates, targetType]
  );

  const personalCount = useMemo(
    () => typedTemplates.filter((t) => !t.isSystem).length,
    [typedTemplates]
  );
  const systemCount = useMemo(
    () => typedTemplates.filter((t) => t.isSystem).length,
    [typedTemplates]
  );

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return typedTemplates.filter((t) => {
      if (scopeFilter === 'personal' && t.isSystem) return false;
      if (scopeFilter === 'system' && !t.isSystem) return false;
      if (!q) return true;
      return t.name.toLowerCase().includes(q) || t.prompt.toLowerCase().includes(q);
    });
  }, [typedTemplates, scopeFilter, searchQuery]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-5xl max-h-[88vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-slate-200/80 shrink-0">
          <div className="flex items-center gap-2.5">
            {targetType === 'ai_video' ? (
              <Sparkles size={18} className="text-indigo-600" />
            ) : (
              <ImageIcon size={18} className="text-blue-600" />
            )}
            <div>
              <h3 className="text-base font-bold text-slate-900">
                {targetType === 'ai_video' ? '选择 AI 视频提示词' : '选择生图提示词'}
              </h3>
              <p className="text-xs text-slate-500 tabular-nums">
                点击卡片直接填入 · 我的 {personalCount} · 系统默认 {systemCount}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenLibrary();
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-amber-700 bg-amber-50 hover:bg-amber-100 transition cursor-pointer whitespace-nowrap"
            >
              <BookMarked size={13} />
              管理提示词库
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition cursor-pointer"
              aria-label="关闭选词弹窗"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-3 bg-slate-50/70 border-b border-slate-200/70 shrink-0">
          <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
            <button
              type="button"
              onClick={() => setScopeFilter('all')}
              className={`px-3 py-1 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap tabular-nums ${
                scopeFilter === 'all'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              全部 ({typedTemplates.length})
            </button>
            <button
              type="button"
              onClick={() => setScopeFilter('personal')}
              className={`px-3 py-1 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap tabular-nums ${
                scopeFilter === 'personal'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              我的 ({personalCount})
            </button>
            <button
              type="button"
              onClick={() => setScopeFilter('system')}
              className={`inline-flex items-center gap-1 px-3 py-1 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap tabular-nums ${
                scopeFilter === 'system'
                  ? 'bg-white text-amber-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <ShieldCheck size={12} />
              系统默认 ({systemCount})
            </button>
          </div>

          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索提示词名称或正文..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500"
            />
          </div>
        </div>

        {/* Visual Grid */}
        <div className="flex-1 overflow-y-auto p-6">
          {filtered.length === 0 ? (
            <div className="py-16 text-center space-y-3">
              <p className="text-sm font-medium text-slate-500">
                {typedTemplates.length === 0
                  ? `暂无${targetType === 'ai_video' ? ' AI 视频' : '生图'}提示词模板`
                  : '没有匹配的提示词'}
              </p>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenLibrary();
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 transition cursor-pointer"
              >
                <BookMarked size={14} />
                前往提示词库添加
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
              {filtered.map((tpl) => {
                const refImages = tpl.media.filter((m) => m.kind === 'image' && m.role === 'reference');
                const videoCount = tpl.media.filter((m) => m.kind === 'video').length;
                const imageCount = tpl.media.filter((m) => m.kind === 'image').length;

                return (
                  <div
                    key={`${tpl.scope}_${tpl.id}`}
                    onClick={() => {
                      onSelectPrompt(tpl, false);
                      onClose();
                    }}
                    className="group bg-white border border-slate-200/90 hover:border-amber-500 rounded-xl overflow-hidden transition-all duration-150 cursor-pointer flex flex-col hover:shadow-md"
                  >
                    <div className="relative aspect-[9/16] overflow-hidden border-b border-slate-100">
                      <PickerCardMedia template={tpl} />

                      {/* Scrim & Media count */}
                      {tpl.media.length > 0 && (
                        <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-slate-950/70 text-[10px] font-medium text-white tabular-nums flex items-center gap-1">
                          {videoCount > 0 && <Film size={10} />}
                          {imageCount > 0 && videoCount === 0 && <ImageIcon size={10} />}
                          <span>{tpl.media.length}</span>
                        </div>
                      )}

                      {/* Hover Quick Apply */}
                      <div className="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-black/80 via-black/45 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-150 flex flex-col gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectPrompt(tpl, false);
                            onClose();
                          }}
                          className="w-full py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-semibold transition cursor-pointer"
                        >
                          填入提示词
                        </button>
                        {refImages.length > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectPrompt(tpl, true);
                              onClose();
                            }}
                            className="w-full py-1 rounded-lg bg-white/95 hover:bg-white text-slate-800 text-[11px] font-semibold transition cursor-pointer"
                          >
                            连同 {refImages.length} 张参考图填入
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="p-2.5 space-y-1 flex-1 flex flex-col justify-between">
                      <div>
                        <p className="text-xs font-semibold text-slate-900 truncate" title={tpl.name}>
                          {tpl.name}
                        </p>
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-400 mt-0.5">
                          <span className={tpl.isSystem ? 'text-amber-600 font-medium' : ''}>
                            {tpl.isSystem ? '系统默认' : '我的'}
                          </span>
                          {refImages.length > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="tabular-nums">含 {refImages.length} 参考图</span>
                            </>
                          )}
                        </div>
                      </div>
                      <p className="text-[11px] text-slate-500 line-clamp-2 leading-relaxed">
                        {tpl.prompt}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
