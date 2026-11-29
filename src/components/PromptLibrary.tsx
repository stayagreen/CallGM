import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  BookMarked,
  Check,
  Copy,
  CopyPlus,
  Edit2,
  Film,
  Image as ImageIcon,
  PlayCircle,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  User,
  X,
} from 'lucide-react';
import {
  resolvePromptMediaThumbnail,
  type PromptMediaItem,
  type PromptTemplate,
  type PromptTemplateScope,
  type PromptTemplateType,
} from '../types/promptLibrary';

interface PromptLibraryProps {
  templates: PromptTemplate[];
  isAdmin: boolean;
  isLoading: boolean;
  onCreateNew: (defaultType: PromptTemplateType, defaultScope: PromptTemplateScope) => void;
  onEditTemplate: (template: PromptTemplate) => void;
  onDeleteTemplate: (template: PromptTemplate) => Promise<void>;
  onForkToPersonal: (template: PromptTemplate) => Promise<void>;
  onUseTemplate: (template: PromptTemplate, includeReferenceImages: boolean) => void;
  onViewImage: (url: string) => void;
  onViewVideo: (url: string) => void;
}

const CardCoverPreview: React.FC<{ template: PromptTemplate; isHovered: boolean }> = ({
  template,
  isHovered,
}) => {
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
      <div className="w-full h-full p-3.5 flex flex-col justify-between bg-gradient-to-br from-slate-50 via-white to-amber-50/50">
        <span className="text-[11px] font-medium text-slate-400">
          {template.type === 'ai_video' ? 'AI视频提示词' : '生图提示词'}
        </span>
        <p className="text-xs leading-relaxed text-slate-600 line-clamp-7 whitespace-pre-wrap break-words">
          {template.prompt}
        </p>
        <span className="text-[11px] text-slate-400">点击补充示例图或视频</span>
      </div>
    );
  }

  const coverThumb = resolvePromptMediaThumbnail(cover);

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
            className="w-full h-full object-cover opacity-90"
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
        <span className="absolute top-2 left-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-950/70 text-[10px] font-medium text-white pointer-events-none">
          <PlayCircle size={11} /> 视频
        </span>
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

export const PromptLibrary: React.FC<PromptLibraryProps> = ({
  templates,
  isAdmin,
  isLoading,
  onCreateNew,
  onEditTemplate,
  onDeleteTemplate,
  onForkToPersonal,
  onUseTemplate,
  onViewImage,
  onViewVideo,
}) => {
  const [scopeFilter, setScopeFilter] = useState<'all' | 'personal' | 'system'>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | PromptTemplateType>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeTemplateKey, setActiveTemplateKey] = useState<string | null>(null);
  const [activeMediaIndex, setActiveMediaIndex] = useState(0);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [forkingKey, setForkingKey] = useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const cardClickTimerRef = useRef<number | null>(null);

  const clearCardClickTimer = () => {
    if (cardClickTimerRef.current !== null) {
      window.clearTimeout(cardClickTimerRef.current);
      cardClickTimerRef.current = null;
    }
  };

  useEffect(() => () => clearCardClickTimer(), []);

  const personalCount = useMemo(() => templates.filter((t) => !t.isSystem).length, [templates]);
  const systemCount = useMemo(() => templates.filter((t) => t.isSystem).length, [templates]);

  const filteredTemplates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return templates.filter((t) => {
      if (scopeFilter === 'personal' && t.isSystem) return false;
      if (scopeFilter === 'system' && !t.isSystem) return false;
      if (typeFilter !== 'all' && t.type !== typeFilter) return false;
      if (!q) return true;
      return t.name.toLowerCase().includes(q) || t.prompt.toLowerCase().includes(q);
    });
  }, [templates, scopeFilter, typeFilter, searchQuery]);

  const makeKey = (t: PromptTemplate) => `${t.scope}:${t.type}:${t.id}`;

  const activeTemplate = useMemo(
    () => (activeTemplateKey ? templates.find((t) => makeKey(t) === activeTemplateKey) || null : null),
    [templates, activeTemplateKey]
  );

  const openDetail = (t: PromptTemplate) => {
    setActiveTemplateKey(makeKey(t));
    setActiveMediaIndex(0);
    setConfirmDeleteKey(null);
  };

  const handleCopy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } catch {
      // Clipboard fallback omitted intentionally in restricted sandboxes
    }
  };

  const defaultCreateType: PromptTemplateType = typeFilter === 'ai_video' ? 'ai_video' : 'image';
  const defaultCreateScope: PromptTemplateScope =
    isAdmin && scopeFilter === 'system' ? 'system' : 'personal';

  const canModifyTemplate = (t: PromptTemplate) => (!t.isSystem ? true : isAdmin);

  return (
    <div className="space-y-4">
      {/* Header Row */}
      <div className="bg-white border border-slate-200/90 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <BookMarked size={20} className="text-amber-600" />
              <h2 className="text-lg font-bold text-slate-900">提示词库</h2>
            </div>
            <p className="text-xs text-slate-500 mt-1 tabular-nums">
              我的提示词 {personalCount} 条
              <span className="mx-1.5" aria-hidden="true">·</span>
              系统默认库 {systemCount} 条（全员可用{isAdmin ? '，管理员可维护' : '，只读共享'}）
            </p>
          </div>

          <button
            type="button"
            onClick={() => onCreateNew(defaultCreateType, defaultCreateScope)}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 transition shadow-xs cursor-pointer whitespace-nowrap"
          >
            <Plus size={15} />
            新建提示词
          </button>
        </div>

        {/* Filter & Search Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-3 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-2">
            {/* Scope Segmented Control */}
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() => setScopeFilter('all')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap tabular-nums ${
                  scopeFilter === 'all'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                全部 ({templates.length})
              </button>
              <button
                type="button"
                onClick={() => setScopeFilter('personal')}
                className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap tabular-nums ${
                  scopeFilter === 'personal'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <User size={12} />
                我的 ({personalCount})
              </button>
              <button
                type="button"
                onClick={() => setScopeFilter('system')}
                className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap tabular-nums ${
                  scopeFilter === 'system'
                    ? 'bg-white text-amber-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <ShieldCheck size={12} />
                系统默认 ({systemCount})
              </button>
            </div>

            {/* Type Segmented Control */}
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() => setTypeFilter('all')}
                className={`px-2.5 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                  typeFilter === 'all'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                全部类型
              </button>
              <button
                type="button"
                onClick={() => setTypeFilter('image')}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                  typeFilter === 'image'
                    ? 'bg-white text-blue-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <ImageIcon size={12} />
                生图
              </button>
              <button
                type="button"
                onClick={() => setTypeFilter('ai_video')}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                  typeFilter === 'ai_video'
                    ? 'bg-white text-indigo-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Sparkles size={12} />
                AI视频
              </button>
            </div>
          </div>

          {/* Search */}
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索提示词名称或内容..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition"
            />
          </div>
        </div>
      </div>

      {/* Cards Grid */}
      {isLoading ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
          {Array.from({ length: 10 }).map((_, idx) => (
            <div
              key={idx}
              className="bg-white border border-slate-200/80 rounded-2xl overflow-hidden animate-pulse"
            >
              <div className="aspect-[9/16] bg-slate-100" />
              <div className="p-3 space-y-2">
                <div className="h-3.5 bg-slate-200 rounded w-3/4" />
                <div className="h-3 bg-slate-100 rounded w-1/2" />
              </div>
            </div>
          ))}
        </div>
      ) : filteredTemplates.length === 0 ? (
        <div className="bg-white border border-slate-200/90 border-dashed rounded-2xl py-16 px-6 text-center space-y-3">
          <BookMarked size={36} className="mx-auto text-slate-300" />
          <div className="space-y-1">
            <p className="text-sm font-semibold text-slate-700">
              {templates.length === 0
                ? '提示词库还是空的'
                : scopeFilter === 'system'
                  ? '系统默认库暂未添加提示词'
                  : '没有找到符合筛选条件的提示词'}
            </p>
            <p className="text-xs text-slate-400">
              你可以直接新建带图/视频示例的提示词，或在任务记录中点击「存为提示词」一键入库
            </p>
          </div>
          {(scopeFilter !== 'system' || isAdmin) && (
            <button
              type="button"
              onClick={() => onCreateNew(defaultCreateType, defaultCreateScope)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 transition cursor-pointer"
            >
              <Plus size={14} />
              {scopeFilter === 'system' && isAdmin ? '添加第一条系统默认提示词' : '新建第一条提示词'}
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
          {filteredTemplates.map((tpl) => {
            const key = makeKey(tpl);
            const imgCount = tpl.media.filter((m) => m.kind === 'image').length;
            const vidCount = tpl.media.filter((m) => m.kind === 'video').length;

            return (
              <article
                key={key}
                onMouseEnter={() => setHoveredKey(key)}
                onMouseLeave={() => setHoveredKey((prev) => (prev === key ? null : prev))}
                onClick={() => {
                  clearCardClickTimer();
                  if (tpl.media.length > 0) {
                    cardClickTimerRef.current = window.setTimeout(() => {
                      cardClickTimerRef.current = null;
                      openDetail(tpl);
                    }, 210);
                  } else {
                    openDetail(tpl);
                  }
                }}
                onDoubleClick={(e) => {
                  clearCardClickTimer();
                  const firstVideo = tpl.media.find((m) => m.kind === 'video');
                  if (firstVideo) {
                    e.stopPropagation();
                    onViewVideo(firstVideo.url);
                  } else if (tpl.media[0]?.kind === 'image') {
                    e.stopPropagation();
                    onViewImage(tpl.media[0].url);
                  }
                }}
                className="group bg-white border border-slate-200/90 hover:border-amber-400 rounded-2xl overflow-hidden transition-all duration-150 cursor-pointer flex flex-col hover:shadow-md"
              >
                {/* 9:16 Cover */}
                <div className="relative aspect-[9/16] overflow-hidden border-b border-slate-100">
                  <CardCoverPreview template={tpl} isHovered={hoveredKey === key} />

                  {/* Media Count Indicator */}
                  {tpl.media.length > 0 && (
                    <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-slate-950/70 text-[10px] font-medium text-white tabular-nums flex items-center gap-1">
                      {imgCount > 0 && (
                        <span className="inline-flex items-center gap-0.5">
                          <ImageIcon size={10} /> {imgCount}
                        </span>
                      )}
                      {vidCount > 0 && (
                        <span className="inline-flex items-center gap-0.5">
                          <Film size={10} /> {vidCount}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Quick Hover Actions */}
                  <div className="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-black/80 via-black/45 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-150 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onUseTemplate(tpl, false);
                      }}
                      className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-semibold transition cursor-pointer whitespace-nowrap"
                    >
                      一键使用
                      <ArrowRight size={12} />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCopy(tpl.prompt, key);
                      }}
                      className="p-1.5 rounded-lg bg-white/95 hover:bg-white text-slate-700 transition cursor-pointer"
                      title="复制提示词"
                    >
                      {copiedKey === key ? (
                        <Check size={13} className="text-emerald-600" />
                      ) : (
                        <Copy size={13} />
                      )}
                    </button>
                  </div>
                </div>

                {/* Clean Card Footer (Zero Pill Sandwich) */}
                <div className="p-3 space-y-1 flex-1 flex flex-col justify-between">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 truncate" title={tpl.name}>
                      {tpl.name}
                    </h3>
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-400 mt-0.5">
                      <span className={tpl.type === 'ai_video' ? 'text-indigo-600 font-medium' : 'text-blue-600 font-medium'}>
                        {tpl.type === 'ai_video' ? 'AI视频' : '生图'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className={tpl.isSystem ? 'text-amber-600 font-medium' : 'text-slate-500'}>
                        {tpl.isSystem ? '系统默认' : '我的'}
                      </span>
                    </div>
                  </div>
                  <p className="text-xs text-slate-500 line-clamp-2 leading-relaxed">
                    {tpl.prompt}
                  </p>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Detail Lightbox Modal */}
      {activeTemplate && (() => {
        const key = makeKey(activeTemplate);
        const mediaList: PromptMediaItem[] = activeTemplate.media || [];
        const currentMedia = mediaList[activeMediaIndex] || mediaList[0] || null;
        const refImages = mediaList.filter((m) => m.kind === 'image' && m.role === 'reference');
        const editable = canModifyTemplate(activeTemplate);

        return (
          <div
            className="fixed inset-0 z-[65] bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4"
            onClick={() => setActiveTemplateKey(null)}
          >
            <div
              className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Modal Top Bar */}
              <div className="flex items-center justify-between gap-3 px-6 py-4 border-b border-slate-200/80 shrink-0">
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-slate-900 truncate">
                    {activeTemplate.name}
                  </h3>
                  <div className="flex items-center gap-2 text-xs text-slate-500 mt-0.5">
                    <span className={activeTemplate.type === 'ai_video' ? 'text-indigo-600 font-medium' : 'text-blue-600 font-medium'}>
                      {activeTemplate.type === 'ai_video' ? 'AI视频提示词' : '生图提示词'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className={activeTemplate.isSystem ? 'text-amber-700 font-medium' : 'text-slate-600'}>
                      {activeTemplate.isSystem ? '系统默认库（全员可见）' : '我的提示词'}
                    </span>
                    {mediaList.length > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">{mediaList.length} 个示例</span>
                      </>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setActiveTemplateKey(null)}
                  className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition cursor-pointer shrink-0"
                  aria-label="关闭详情"
                >
                  <X size={18} />
                </button>
              </div>

              {/* Modal Body: Split Media Showcase + Prompt Details */}
              <div className="flex-1 overflow-y-auto grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200/80">
                {/* Left: Media Showcase */}
                <div className="lg:col-span-6 p-5 bg-slate-50/70 flex flex-col gap-3">
                  {currentMedia ? (
                    <>
                      <div className="relative aspect-[9/16] max-h-[54vh] mx-auto w-full max-w-[300px] rounded-xl overflow-hidden bg-slate-950 border border-slate-200 flex items-center justify-center">
                        {currentMedia.kind === 'video' ? (
                          <video
                            key={currentMedia.url}
                            src={currentMedia.url}
                            poster={resolvePromptMediaThumbnail(currentMedia) || undefined}
                            controls
                            playsInline
                            className="w-full h-full object-contain bg-black"
                          />
                        ) : (
                          <img
                            src={currentMedia.url}
                            alt={activeTemplate.name}
                            referrerPolicy="no-referrer"
                            onClick={() => onViewImage(currentMedia.url)}
                            className="w-full h-full object-contain cursor-zoom-in bg-slate-900"
                          />
                        )}
                      </div>

                      <div className="flex items-center justify-between text-xs text-slate-500 px-1">
                        <span>
                          {currentMedia.kind === 'video'
                            ? '示例视频'
                            : currentMedia.role === 'reference'
                              ? '参考图（垫图）'
                              : '效果示例图'}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            currentMedia.kind === 'video'
                              ? onViewVideo(currentMedia.url)
                              : onViewImage(currentMedia.url)
                          }
                          className="text-amber-700 hover:text-amber-800 font-medium cursor-pointer"
                        >
                          放大查看
                        </button>
                      </div>

                      {mediaList.length > 1 && (
                        <div className="flex items-center gap-2 overflow-x-auto pb-1">
                          {mediaList.map((m, idx) => {
                            const thumb = resolvePromptMediaThumbnail(m);
                            return (
                              <button
                                key={m.id}
                                type="button"
                                onClick={() => setActiveMediaIndex(idx)}
                                className={`relative w-12 aspect-[9/16] rounded-lg overflow-hidden border shrink-0 cursor-pointer transition bg-slate-900 ${
                                  idx === activeMediaIndex
                                    ? 'border-amber-500 ring-2 ring-amber-500/35'
                                    : 'border-slate-200 opacity-75 hover:opacity-100'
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
                                    <PlayCircle size={15} className="text-white drop-shadow" />
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="flex-1 min-h-[220px] rounded-xl border border-dashed border-slate-200 flex flex-col items-center justify-center text-center p-6 gap-2 bg-white/70">
                      <ImageIcon size={28} className="text-slate-300" />
                      <p className="text-xs font-medium text-slate-500">暂无关联图片或视频示例</p>
                      {editable && (
                        <button
                          type="button"
                          onClick={() => {
                            setActiveTemplateKey(null);
                            onEditTemplate(activeTemplate);
                          }}
                          className="text-xs font-semibold text-amber-700 hover:underline cursor-pointer"
                        >
                          编辑并添加示例
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Right: Prompt Content & Actions */}
                <div className="lg:col-span-6 p-5 flex flex-col justify-between gap-5">
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-500">提示词正文</span>
                      <button
                        type="button"
                        onClick={() => handleCopy(activeTemplate.prompt, key)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 transition cursor-pointer"
                      >
                        {copiedKey === key ? (
                          <Check size={13} className="text-emerald-600" />
                        ) : (
                          <Copy size={13} />
                        )}
                        {copiedKey === key ? '已复制' : '复制全文'}
                      </button>
                    </div>
                    <div className="p-4 rounded-xl bg-slate-50 border border-slate-200/70 text-sm text-slate-800 leading-relaxed whitespace-pre-wrap break-words max-h-[38vh] overflow-y-auto">
                      {activeTemplate.prompt}
                    </div>
                  </div>

                  <div className="space-y-3 pt-3 border-t border-slate-100">
                    {/* Primary Action */}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          onUseTemplate(activeTemplate, false);
                          setActiveTemplateKey(null);
                        }}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 transition cursor-pointer whitespace-nowrap"
                      >
                        一键填入{activeTemplate.type === 'ai_video' ? 'AI视频任务' : '生图任务'}
                        <ArrowRight size={14} />
                      </button>

                      {refImages.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            onUseTemplate(activeTemplate, true);
                            setActiveTemplateKey(null);
                          }}
                          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-semibold bg-blue-50 text-blue-700 hover:bg-blue-100 transition cursor-pointer whitespace-nowrap"
                        >
                          连同 {refImages.length} 张参考图填入
                        </button>
                      )}
                    </div>

                    {/* Secondary Maintenance Actions */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {!editable && activeTemplate.isSystem ? (
                        <button
                          type="button"
                          disabled={forkingKey === key}
                          onClick={async () => {
                            setForkingKey(key);
                            try {
                              await onForkToPersonal(activeTemplate);
                              setActiveTemplateKey(null);
                            } finally {
                              setForkingKey(null);
                            }
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 transition cursor-pointer disabled:opacity-50"
                        >
                          <CopyPlus size={13} />
                          {forkingKey === key ? '复制中...' : '复制到我的词库以便修改'}
                        </button>
                      ) : (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveTemplateKey(null);
                              onEditTemplate(activeTemplate);
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 transition cursor-pointer"
                          >
                            <Edit2 size={13} />
                            编辑
                          </button>

                          {confirmDeleteKey === key ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={async () => {
                                  await onDeleteTemplate(activeTemplate);
                                  setActiveTemplateKey(null);
                                  setConfirmDeleteKey(null);
                                }}
                                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 text-white hover:bg-rose-700 transition cursor-pointer"
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteKey(null)}
                                className="px-2.5 py-1.5 rounded-lg text-xs text-slate-500 hover:bg-slate-100 cursor-pointer"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteKey(key)}
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium text-rose-600 hover:bg-rose-50 transition cursor-pointer"
                            >
                              <Trash2 size={13} />
                              删除
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
