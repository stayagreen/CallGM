import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookMarked,
  Film,
  Image as ImageIcon,
  Maximize2,
  PlayCircle,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  resolvePromptMediaThumbnail,
  type PromptMediaItem,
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

const PickerCardMedia: React.FC<{
  template: PromptTemplate;
  isHovered: boolean;
}> = ({ template, isHovered }) => {
  const cover = template.media[0];
  const previewVideo = useMemo(
    () => template.media.find((m) => m.kind === 'video') || null,
    [template.media]
  );
  const [thumbFailed, setThumbFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (isHovered) {
      el.currentTime = 0;
      el.play().catch(() => {});
    } else {
      el.pause();
      el.currentTime = 0;
    }
  }, [isHovered]);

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

  const coverThumb = resolvePromptMediaThumbnail(cover);

  // If this template has a video (either as cover or attached media), hovering plays the example video seamlessly
  if (cover.kind === 'video' || (previewVideo && isHovered)) {
    const activeVideo = cover.kind === 'video' ? cover : previewVideo!;
    const posterUrl = resolvePromptMediaThumbnail(activeVideo) || coverThumb;

    return (
      <div className="relative w-full h-full bg-slate-950">
        {!isHovered && posterUrl && !thumbFailed ? (
          <img
            src={posterUrl}
            alt={template.name}
            referrerPolicy="no-referrer"
            loading="lazy"
            className="w-full h-full object-cover opacity-90 transition"
            onError={() => setThumbFailed(true)}
          />
        ) : (
          <video
            ref={videoRef}
            src={activeVideo.url}
            poster={posterUrl && !thumbFailed ? posterUrl : undefined}
            muted
            loop
            autoPlay={isHovered}
            playsInline
            preload={isHovered ? 'auto' : 'metadata'}
            className="w-full h-full object-cover"
          />
        )}

        {!isHovered && (
          <span className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <PlayCircle size={32} className="text-white/90 drop-shadow" />
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="relative w-full h-full bg-slate-100">
      <img
        src={coverThumb || cover.url}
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
  const [hoveredCardKey, setHoveredCardKey] = useState<string | null>(null);
  const [zoomedPreview, setZoomedPreview] = useState<{
    template: PromptTemplate;
    mediaIndex: number;
  } | null>(null);
  const singleClickTimerRef = useRef<number | null>(null);

  const clearSingleClickTimer = () => {
    if (singleClickTimerRef.current !== null) {
      window.clearTimeout(singleClickTimerRef.current);
      singleClickTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    setSearchQuery('');
    setHoveredCardKey(null);
    setZoomedPreview(null);
    return () => clearSingleClickTimer();
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (zoomedPreview) {
          setZoomedPreview(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, zoomedPreview, onClose]);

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

  const openZoomedMedia = (tpl: PromptTemplate) => {
    clearSingleClickTimer();
    if (!tpl.media || tpl.media.length === 0) return;
    const firstVideoIdx = tpl.media.findIndex((m) => m.kind === 'video');
    setZoomedPreview({
      template: tpl,
      mediaIndex: firstVideoIdx >= 0 ? firstVideoIdx : 0,
    });
  };

  const handleCardSingleClick = (tpl: PromptTemplate) => {
    clearSingleClickTimer();
    if (tpl.media && tpl.media.length > 0) {
      // Short disambiguation window so double-clicking to zoom never closes the picker
      singleClickTimerRef.current = window.setTimeout(() => {
        singleClickTimerRef.current = null;
        onSelectPrompt(tpl, false);
        onClose();
      }, 220);
    } else {
      onSelectPrompt(tpl, false);
      onClose();
    }
  };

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
                单击填入 · 悬停预览视频 · 双击放大查看 · 我的 {personalCount} · 系统默认 {systemCount}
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
                const cardKey = `${tpl.scope}_${tpl.id}`;
                const isHovered = hoveredCardKey === cardKey;
                const refImages = tpl.media.filter((m) => m.kind === 'image' && m.role === 'reference');
                const videoCount = tpl.media.filter((m) => m.kind === 'video').length;
                const imageCount = tpl.media.filter((m) => m.kind === 'image').length;

                return (
                  <div
                    key={cardKey}
                    onMouseEnter={() => setHoveredCardKey(cardKey)}
                    onMouseLeave={() =>
                      setHoveredCardKey((prev) => (prev === cardKey ? null : prev))
                    }
                    onClick={() => handleCardSingleClick(tpl)}
                    onDoubleClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openZoomedMedia(tpl);
                    }}
                    className="group bg-white border border-slate-200/90 hover:border-amber-500 rounded-xl overflow-hidden transition-all duration-150 cursor-pointer flex flex-col hover:shadow-md select-none"
                  >
                    <div className="relative aspect-[9/16] overflow-hidden border-b border-slate-100">
                      <PickerCardMedia template={tpl} isHovered={isHovered} />

                      {/* Media count & Zoom button */}
                      {tpl.media.length > 0 && (
                        <div className="absolute top-2 inset-x-2 flex items-center justify-between pointer-events-none">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openZoomedMedia(tpl);
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            className="pointer-events-auto p-1.5 rounded-lg bg-slate-950/65 hover:bg-slate-950/85 text-white opacity-0 group-hover:opacity-100 transition cursor-pointer"
                            title="放大查看（也可双击卡片）"
                          >
                            <Maximize2 size={12} />
                          </button>

                          <div className="px-1.5 py-0.5 rounded bg-slate-950/70 text-[10px] font-medium text-white tabular-nums flex items-center gap-1 ml-auto">
                            {videoCount > 0 && <Film size={10} />}
                            {imageCount > 0 && videoCount === 0 && <ImageIcon size={10} />}
                            <span>{tpl.media.length}</span>
                          </div>
                        </div>
                      )}

                      {/* Hover Quick Apply */}
                      <div className="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-black/80 via-black/45 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-150 flex flex-col gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            clearSingleClickTimer();
                            onSelectPrompt(tpl, false);
                            onClose();
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                          className="w-full py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-semibold transition cursor-pointer"
                        >
                          填入提示词
                        </button>
                        {refImages.length > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              clearSingleClickTimer();
                              onSelectPrompt(tpl, true);
                              onClose();
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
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

      {/* Enlarged Video / Image Preview Lightbox (Double-Click or Maximize Button) */}
      {zoomedPreview && (() => {
        const { template, mediaIndex } = zoomedPreview;
        const list: PromptMediaItem[] = template.media || [];
        const current = list[mediaIndex] || list[0];
        if (!current) return null;
        const refImages = list.filter((m) => m.kind === 'image' && m.role === 'reference');

        return (
          <div
            className="fixed inset-0 z-[80] bg-black/85 backdrop-blur-xs flex items-center justify-center p-4"
            onClick={(e) => {
              e.stopPropagation();
              setZoomedPreview(null);
            }}
          >
            <div
              className="relative w-full max-w-3xl max-h-[92vh] bg-slate-950 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Top Bar */}
              <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-800/90 text-white shrink-0">
                <div className="min-w-0">
                  <h4 className="text-sm font-semibold truncate">{template.name}</h4>
                  <p className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
                    {current.kind === 'video'
                      ? '示例视频'
                      : current.role === 'reference'
                        ? '参考图（垫图）'
                        : '效果示例图'}
                    {list.length > 1 ? ` · ${mediaIndex + 1} / ${list.length}` : ''}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      onSelectPrompt(template, false);
                      setZoomedPreview(null);
                      onClose();
                    }}
                    className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-semibold transition cursor-pointer whitespace-nowrap"
                  >
                    使用此提示词
                  </button>
                  {refImages.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        onSelectPrompt(template, true);
                        setZoomedPreview(null);
                        onClose();
                      }}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-semibold transition cursor-pointer whitespace-nowrap hidden sm:inline-flex"
                    >
                      连同参考图填入
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setZoomedPreview(null)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer"
                    aria-label="关闭放大预览"
                  >
                    <X size={18} />
                  </button>
                </div>
              </div>

              {/* Main Stage */}
              <div className="flex-1 min-h-0 flex items-center justify-center bg-black p-3">
                {current.kind === 'video' ? (
                  <video
                    key={current.url}
                    src={current.url}
                    poster={resolvePromptMediaThumbnail(current) || undefined}
                    controls
                    autoPlay
                    loop
                    playsInline
                    className="max-h-[70vh] max-w-full rounded-xl bg-black"
                  />
                ) : (
                  <img
                    src={current.url}
                    alt={template.name}
                    referrerPolicy="no-referrer"
                    className="max-h-[70vh] max-w-full object-contain rounded-xl"
                  />
                )}
              </div>

              {/* Multi-media thumbnail switcher */}
              {list.length > 1 && (
                <div className="flex items-center justify-center gap-2 px-4 py-2.5 border-t border-slate-800/90 bg-slate-950 overflow-x-auto shrink-0">
                  {list.map((m, idx) => {
                    const thumb = resolvePromptMediaThumbnail(m);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setZoomedPreview({ template, mediaIndex: idx })}
                        className={`relative w-11 aspect-[9/16] rounded-lg overflow-hidden border shrink-0 cursor-pointer transition bg-slate-900 ${
                          idx === mediaIndex
                            ? 'border-amber-500 ring-2 ring-amber-500/40'
                            : 'border-slate-700 opacity-70 hover:opacity-100'
                        }`}
                      >
                        {m.kind === 'video' ? (
                          thumb ? (
                            <img
                              src={thumb}
                              alt={`视频 ${idx + 1}`}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <video
                              src={m.url}
                              muted
                              playsInline
                              preload="metadata"
                              className="w-full h-full object-cover"
                            />
                          )
                        ) : (
                          <img
                            src={thumb || m.url}
                            alt={`图片 ${idx + 1}`}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        )}
                        {m.kind === 'video' && (
                          <span className="absolute inset-0 flex items-center justify-center pointer-events-none">
                            <PlayCircle size={14} className="text-white drop-shadow" />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
};
