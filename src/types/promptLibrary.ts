export type PromptTemplateType = 'image' | 'ai_video';
export type PromptTemplateScope = 'personal' | 'system';
export type PromptMediaKind = 'image' | 'video';
export type PromptMediaRole = 'example' | 'reference';

export interface PromptMediaItem {
  id: string;
  kind: PromptMediaKind;
  url: string;
  thumbnailUrl?: string;
  role?: PromptMediaRole;
}

export interface PromptTemplate {
  id: string;
  type: PromptTemplateType;
  name: string;
  prompt: string;
  media: PromptMediaItem[];
  scope: PromptTemplateScope;
  isSystem: boolean;
  updatedAt?: string;
}

export interface PromptDraftInput {
  id?: string;
  type: PromptTemplateType;
  scope: PromptTemplateScope;
  name: string;
  prompt: string;
  media: PromptMediaItem[];
  previousType?: PromptTemplateType;
  previousScope?: PromptTemplateScope;
}

export interface SimpleGalleryImage {
  id: number;
  path: string;
  username?: string;
  createdAt?: string;
}

export interface SimpleGalleryVideo {
  id: number;
  path: string;
  username?: string;
  createdAt?: string;
  resolutionTag?: string;
}

export function resolvePromptMediaThumbnail(item: PromptMediaItem): string {
  if (item.thumbnailUrl) return item.thumbnailUrl;
  const raw = item.url || '';
  if (item.kind === 'image') {
    if (raw.startsWith('/uploads/')) {
      return raw.replace('/uploads/', '/api/thumbnails/uploads/');
    }
    if (raw.startsWith('/downloads/')) {
      return raw.replace('/downloads/', '/api/thumbnails/downloads/');
    }
    return raw;
  }
  if (raw.startsWith('/downloads/videos/')) {
    const clean = raw.replace(/^\/downloads\/videos\//, '');
    return `/api/thumbnails/videos/${clean.replace(/\.[^/.]+$/, '.jpg')}`;
  }
  return '';
}

export function buildImageUrlFromGalleryPath(assetPath: string): string {
  if (!assetPath) return '';
  if (assetPath.startsWith('/')) return assetPath;
  if (assetPath.startsWith('uploads/')) return `/${assetPath}`;
  if (assetPath.startsWith('downloads/')) return `/${assetPath}`;
  return `/downloads/${assetPath}`;
}

export function buildVideoUrlFromGalleryPath(assetPath: string): { url: string; thumbnailUrl: string } {
  const clean = (assetPath || '').replace(/^\/?downloads\/videos\//, '').replace(/^\/+/, '');
  return {
    url: `/downloads/videos/${clean}`,
    thumbnailUrl: `/api/thumbnails/videos/${clean.replace(/\.[^/.]+$/, '.jpg')}`,
  };
}
