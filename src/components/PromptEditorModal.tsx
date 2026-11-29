import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Film,
  Image as ImageIcon,
  Loader2,
  PlayCircle,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react';
import {
  buildImageUrlFromGalleryPath,
  buildVideoUrlFromGalleryPath,
  resolvePromptMediaThumbnail,
  type PromptDraftInput,
  type PromptMediaItem,
  type PromptTemplateScope,
  type PromptTemplateType,
  type SimpleGalleryImage,
  type SimpleGalleryVideo,
} from '../types/promptLibrary';

interface PromptEditorModalProps {
  isOpen: boolean;
  isAdmin: boolean;
  initialDraft: PromptDraftInput | null;
  modalTitle?: string;
  galleryImages: SimpleGalleryImage[];
  videoGallery: SimpleGalleryVideo[];
  onFetchGallery: () => void;
  onFetchVideoGallery: () => void;
  onClose: () => void;
  onSave: (draft: PromptDraftInput) => Promise<void>;
}

const fileToDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取本地文件失败'));
    reader.readAsDataURL(file);
  });

export const PromptEditorModal: React.FC<PromptEditorModalProps> = ({
  isOpen,
  isAdmin,
  initialDraft,
  modalTitle,
  galleryImages,
  videoGallery,
  onFetchGallery,
  onFetchVideoGallery,
  onClose,
  onSave,
}) => {
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [type, setType] = useState<PromptTemplateType>('image');
  const [scope, setScope] = useState<PromptTemplateScope>('personal');
  const [media, setMedia] = useState<PromptMediaItem[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [assetPickerTab, setAssetPickerTab] = useState<'none' | 'gallery' | 'video'>('none');

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen || !initialDraft) return;
    setName(initialDraft.name || '');
    setPrompt(initialDraft.prompt || '');
    setType(initialDraft.type || 'image');
    setScope(isAdmin ? initialDraft.scope || 'personal' : 'personal');
    setMedia(Array.isArray(initialDraft.media) ? initialDraft.media : []);
    setErrorMsg(null);
    setAssetPickerTab('none');
  }, [isOpen, initialDraft, isAdmin]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSaving && !isUploading) onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, isSaving, isUploading, onClose]);

  if (!isOpen || !initialDraft) return null;

  const isEditing = Boolean(initialDraft.id);
  const effectiveScope: PromptTemplateScope = isAdmin ? scope : 'personal';

  const handleLocalUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []) as File[];
    e.target.value = '';
    if (files.length === 0) return;

    setErrorMsg(null);
    setIsUploading(true);
    try {
      const uploadedItems: PromptMediaItem[] = [];
      for (const file of files) {
        if (media.length + uploadedItems.length >= 20) {
          setErrorMsg('单条提示词最多关联 20 个示例素材');
          break;
        }
        const dataUrl = await fileToDataUrl(file);
        const res = await fetch('/api/templates/upload-media', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dataUrl,
            filename: file.name,
            scope: effectiveScope,
          }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok || !payload?.media) {
          throw new Error(payload?.error || `上传 ${file.name} 失败`);
        }
        uploadedItems.push(payload.media as PromptMediaItem);
      }
      if (uploadedItems.length > 0) {
        setMedia((prev) => [...prev, ...uploadedItems].slice(0, 20));
      }
    } catch (err: any) {
      setErrorMsg(err?.message || '上传失败，请检查文件格式与大小');
    } finally {
      setIsUploading(false);
    }
  };

  const toggleGalleryImage = (img: SimpleGalleryImage) => {
    const url = buildImageUrlFromGalleryPath(img.path);
    if (!url) return;
    setMedia((prev) => {
      const exists = prev.some((m) => m.url === url);
      if (exists) return prev.filter((m) => m.url !== url);
      if (prev.length >= 20) return prev;
      return [
        ...prev,
        {
          id: `gal_${img.id}_${Date.now()}`,
          kind: 'image',
          url,
          role: 'example',
        },
      ];
    });
  };

  const toggleGalleryVideo = (vid: SimpleGalleryVideo) => {
    const { url, thumbnailUrl } = buildVideoUrlFromGalleryPath(vid.path);
    if (!url) return;
    setMedia((prev) => {
      const exists = prev.some((m) => m.url === url);
      if (exists) return prev.filter((m) => m.url !== url);
      if (prev.length >= 20) return prev;
      return [
        ...prev,
        {
          id: `vid_${vid.id}_${Date.now()}`,
          kind: 'video',
          url,
          thumbnailUrl,
          role: 'example',
        },
      ];
    });
  };

  const toggleMediaRole = (mediaId: string) => {
    setMedia((prev) =>
      prev.map((m) =>
        m.id === mediaId ? { ...m, role: m.role === 'reference' ? 'example' : 'reference' } : m
      )
    );
  };

  const setAsCover = (index: number) => {
    if (index <= 0) return;
    setMedia((prev) => {
      const next = [...prev];
      const [picked] = next.splice(index, 1);
      return [picked, ...next];
    });
  };

  const removeMedia = (mediaId: string) => {
    setMedia((prev) => prev.filter((m) => m.id !== mediaId));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    const cleanPrompt = prompt.trim();
    if (!cleanName) {
      setErrorMsg('请填写提示词名称');
      return;
    }
    if (!cleanPrompt) {
      setErrorMsg('请填写提示词正文');
      return;
    }

    setErrorMsg(null);
    setIsSaving(true);
    try {
      await onSave({
        id: initialDraft.id,
        type,
        scope: effectiveScope,
        name: cleanName,
        prompt: cleanPrompt,
        media,
        previousType: initialDraft.previousType ?? initialDraft.type,
        previousScope: initialDraft.previousScope ?? initialDraft.scope,
      });
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || '保存失败，请稍后重试');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={() => {
        if (!isSaving && !isUploading) onClose();
      }}
    >
      <div
        className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200/80 shrink-0">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              {modalTitle || (isEditing ? '编辑提示词' : '新建提示词')}
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              支持关联多张示例图片或示例视频，第一项将自动作为卡片封面
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving || isUploading}
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition cursor-pointer disabled:opacity-40"
            aria-label="关闭窗口"
          >
            <X size={18} />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {errorMsg && (
            <div className="px-3.5 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs font-medium text-rose-700">
              {errorMsg}
            </div>
          )}

          {/* Row 1: Type + Scope (Admin only) */}
          <div className="flex flex-wrap items-center gap-4">
            <div className="space-y-1.5">
              <span className="block text-xs font-semibold text-slate-600">适用类型</span>
              <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                <button
                  type="button"
                  onClick={() => setType('image')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                    type === 'image'
                      ? 'bg-white text-blue-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <ImageIcon size={13} />
                  生图提示词
                </button>
                <button
                  type="button"
                  onClick={() => setType('ai_video')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                    type === 'ai_video'
                      ? 'bg-white text-indigo-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Sparkles size={13} />
                  AI视频提示词
                </button>
              </div>
            </div>

            {isAdmin && (
              <div className="space-y-1.5">
                <span className="block text-xs font-semibold text-slate-600">保存位置</span>
                <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setScope('personal')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                      scope === 'personal'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <User size={13} />
                    我的提示词
                  </button>
                  <button
                    type="button"
                    onClick={() => setScope('system')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                      scope === 'system'
                        ? 'bg-amber-600 text-white shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <ShieldCheck size={13} />
                    系统默认库（全员可见）
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Title */}
          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-slate-600">提示词名称</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：国风汉服特写 / 极简产品运镜"
              maxLength={200}
              className="w-full px-3.5 py-2.5 text-sm border border-slate-200 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition"
            />
          </div>

          {/* Prompt Body */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-slate-600">提示词正文</label>
              <span className="text-[11px] text-slate-400 tabular-nums">{prompt.length} 字</span>
            </div>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={5}
              placeholder="输入完整的生图或视频运镜提示词..."
              className="w-full px-3.5 py-3 text-sm leading-relaxed border border-slate-200 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition resize-y"
            />
          </div>

          {/* Example Media Section */}
          <div className="space-y-3 pt-1 border-t border-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="text-xs font-semibold text-slate-700">
                  图片 / 视频示例
                </span>
                <span className="text-xs text-slate-400 ml-2 tabular-nums">
                  {media.length} / 20
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm,video/quicktime"
                  multiple
                  className="hidden"
                  onChange={handleLocalUpload}
                />
                <button
                  type="button"
                  disabled={isUploading || media.length >= 20}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 transition cursor-pointer whitespace-nowrap disabled:opacity-50"
                >
                  {isUploading ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
                  {isUploading ? '上传中...' : '上传本地图/视频'}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (assetPickerTab === 'gallery') {
                      setAssetPickerTab('none');
                    } else {
                      onFetchGallery();
                      setAssetPickerTab('gallery');
                    }
                  }}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer whitespace-nowrap ${
                    assetPickerTab === 'gallery'
                      ? 'bg-amber-50 text-amber-700 border-amber-300'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <ImageIcon size={13} />
                  从图库选
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (assetPickerTab === 'video') {
                      setAssetPickerTab('none');
                    } else {
                      onFetchVideoGallery();
                      setAssetPickerTab('video');
                    }
                  }}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer whitespace-nowrap ${
                    assetPickerTab === 'video'
                      ? 'bg-amber-50 text-amber-700 border-amber-300'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <Film size={13} />
                  从视频库选
                </button>
              </div>
            </div>

            {/* Inline Asset Picker Drawer */}
            {assetPickerTab !== 'none' && (
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700">
                    {assetPickerTab === 'gallery'
                      ? `选择图库素材（点击勾选，共 ${galleryImages.length} 张）`
                      : `选择视频库素材（点击勾选，共 ${videoGallery.length} 条）`}
                  </span>
                  <button
                    type="button"
                    onClick={() => setAssetPickerTab('none')}
                    className="text-slate-500 hover:text-slate-800 font-medium cursor-pointer"
                  >
                    收起
                  </button>
                </div>

                {assetPickerTab === 'gallery' ? (
                  galleryImages.length === 0 ? (
                    <p className="text-xs text-slate-400 py-4 text-center">图库暂无图片</p>
                  ) : (
                    <div className="grid grid-cols-5 sm:grid-cols-7 md:grid-cols-8 gap-2 max-h-48 overflow-y-auto pr-1">
                      {galleryImages.slice(0, 80).map((img) => {
                        const url = buildImageUrlFromGalleryPath(img.path);
                        const thumb = resolvePromptMediaThumbnail({ id: '', kind: 'image', url });
                        const isSelected = media.some((m) => m.url === url);
                        return (
                          <button
                            key={img.id}
                            type="button"
                            onClick={() => toggleGalleryImage(img)}
                            className={`relative aspect-[9/16] rounded-lg overflow-hidden border transition cursor-pointer bg-slate-200 ${
                              isSelected
                                ? 'border-amber-500 ring-2 ring-amber-500/40'
                                : 'border-slate-200 hover:border-slate-400'
                            }`}
                          >
                            <img
                              src={thumb}
                              alt="图库素材"
                              referrerPolicy="no-referrer"
                              loading="lazy"
                              className="w-full h-full object-cover"
                            />
                            {isSelected && (
                              <span className="absolute top-1 right-1 w-5 h-5 rounded-full bg-amber-500 text-white flex items-center justify-center shadow">
                                <Check size={12} />
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )
                ) : videoGallery.length === 0 ? (
                  <p className="text-xs text-slate-400 py-4 text-center">视频库暂无视频</p>
                ) : (
                  <div className="grid grid-cols-5 sm:grid-cols-7 md:grid-cols-8 gap-2 max-h-48 overflow-y-auto pr-1">
                    {videoGallery.slice(0, 80).map((vid) => {
                      const { url, thumbnailUrl } = buildVideoUrlFromGalleryPath(vid.path);
                      const isSelected = media.some((m) => m.url === url);
                      return (
                        <button
                          key={vid.id}
                          type="button"
                          onClick={() => toggleGalleryVideo(vid)}
                          className={`relative aspect-[9/16] rounded-lg overflow-hidden border transition cursor-pointer bg-slate-900 ${
                            isSelected
                              ? 'border-amber-500 ring-2 ring-amber-500/40'
                              : 'border-slate-200 hover:border-slate-400'
                          }`}
                        >
                          <img
                            src={thumbnailUrl}
                            alt="视频封面"
                            referrerPolicy="no-referrer"
                            loading="lazy"
                            className="w-full h-full object-cover opacity-90"
                            onError={(e) => {
                              e.currentTarget.style.display = 'none';
                            }}
                          />
                          <span className="absolute inset-0 flex items-center justify-center pointer-events-none">
                            <PlayCircle size={20} className="text-white/90 drop-shadow" />
                          </span>
                          {isSelected && (
                            <span className="absolute top-1 right-1 w-5 h-5 rounded-full bg-amber-500 text-white flex items-center justify-center shadow">
                              <Check size={12} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Attached Media Strip */}
            {media.length === 0 ? (
              <div className="py-6 px-4 rounded-xl border border-dashed border-slate-200 text-center text-xs text-slate-400">
                暂未添加示例图片或视频（可选：不添加也可直接保存为纯文字提示词）
              </div>
            ) : (
              <div className="grid grid-cols-3 sm:grid-cols-5 md:grid-cols-6 gap-2.5">
                {media.map((item, idx) => {
                  const thumb = resolvePromptMediaThumbnail(item);
                  return (
                    <div
                      key={item.id}
                      className="group relative flex flex-col gap-1"
                    >
                      <div className="relative aspect-[9/16] rounded-xl overflow-hidden border border-slate-200 bg-slate-900">
                        {item.kind === 'video' ? (
                          thumb ? (
                            <img
                              src={thumb}
                              alt={`示例视频 ${idx + 1}`}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover opacity-90"
                              onError={(e) => {
                                e.currentTarget.style.display = 'none';
                              }}
                            />
                          ) : (
                            <video
                              src={item.url}
                              muted
                              playsInline
                              preload="metadata"
                              className="w-full h-full object-cover"
                            />
                          )
                        ) : (
                          <img
                            src={thumb || item.url}
                            alt={`示例图片 ${idx + 1}`}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        )}

                        {item.kind === 'video' && (
                          <span className="absolute inset-0 flex items-center justify-center pointer-events-none">
                            <PlayCircle size={24} className="text-white/90 drop-shadow" />
                          </span>
                        )}

                        {idx === 0 && (
                          <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-slate-950/75 text-[10px] font-semibold text-white">
                            封面
                          </span>
                        )}

                        <button
                          type="button"
                          onClick={() => removeMedia(item.id)}
                          className="absolute top-1 right-1 p-1 rounded-full bg-slate-950/70 text-white hover:bg-rose-600 transition cursor-pointer"
                          title="移除此示例"
                        >
                          <Trash2 size={11} />
                        </button>

                        {idx > 0 && (
                          <button
                            type="button"
                            onClick={() => setAsCover(idx)}
                            className="absolute bottom-1 inset-x-1 py-0.5 rounded bg-slate-950/75 text-[10px] font-medium text-white opacity-0 group-hover:opacity-100 transition cursor-pointer"
                          >
                            设为封面
                          </button>
                        )}
                      </div>

                      {item.kind === 'image' && (
                        <button
                          type="button"
                          onClick={() => toggleMediaRole(item.id)}
                          className={`text-[11px] font-medium text-center py-0.5 rounded transition cursor-pointer ${
                            item.role === 'reference'
                              ? 'text-blue-700 bg-blue-50 hover:bg-blue-100'
                              : 'text-slate-500 hover:bg-slate-100'
                          }`}
                          title="点击切换为效果示例或垫图参考图"
                        >
                          {item.role === 'reference' ? '参考图' : '效果图'}
                        </button>
                      )}
                      {item.kind === 'video' && (
                        <span className="text-[11px] text-slate-400 text-center py-0.5">
                          示例视频
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </form>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2.5 px-6 py-3.5 border-t border-slate-200/80 bg-slate-50/70 shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving || isUploading}
            className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 transition cursor-pointer"
          >
            取消
          </button>
          <button
            type="button"
            disabled={isSaving || isUploading}
            onClick={handleSubmit}
            className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 transition shadow-xs cursor-pointer disabled:opacity-50"
          >
            {isSaving && <Loader2 size={13} className="animate-spin" />}
            {isSaving ? '保存中...' : '保存提示词'}
          </button>
        </div>
      </div>
    </div>
  );
};
