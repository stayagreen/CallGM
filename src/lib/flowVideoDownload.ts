export const FLOW_DOWNLOAD_RESOLUTIONS = ['270p', '720p', '1080p', '4K'] as const;
export type FlowDownloadResolution = typeof FLOW_DOWNLOAD_RESOLUTIONS[number];

export const DEFAULT_FLOW_DOWNLOAD_RESOLUTION: FlowDownloadResolution = '1080p';

export function getFlowDownloadResolution(value: unknown): FlowDownloadResolution {
  if (typeof value !== 'string') return DEFAULT_FLOW_DOWNLOAD_RESOLUTION;
  return FLOW_DOWNLOAD_RESOLUTIONS.find(option => option.toLowerCase() === value.trim().toLowerCase())
    || DEFAULT_FLOW_DOWNLOAD_RESOLUTION;
}

export function matchesFlowDownloadOption(label: string, resolution: FlowDownloadResolution): boolean {
  const text = label.normalize('NFKC');
  if (/\b(?:upgrade|subscribe)\b|升级套餐|订阅|訂閱/i.test(text)) return false;
  switch (resolution) {
    case '270p': return /\b(?:270\s*p|gif)\b/i.test(text);
    case '720p': return /\b720\s*p\b/i.test(text);
    case '1080p': return /\b1080\s*p\b/i.test(text);
    case '4K': return /\b(?:4\s*k|2160\s*p)\b/i.test(text);
  }
}

export type FlowMediaType = 'video' | 'image';

export const FLOW_IMAGE_ASPECT_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16'] as const;
export type FlowImageAspectRatio = typeof FLOW_IMAGE_ASPECT_RATIOS[number];
export const DEFAULT_FLOW_IMAGE_ASPECT_RATIO: FlowImageAspectRatio = '9:16';

export function getFlowImageAspectRatio(value: unknown): FlowImageAspectRatio {
  if (typeof value !== 'string') return DEFAULT_FLOW_IMAGE_ASPECT_RATIO;
  const trimmed = value.trim();
  return (FLOW_IMAGE_ASPECT_RATIOS.find((r) => r === trimmed) || DEFAULT_FLOW_IMAGE_ASPECT_RATIO);
}

export const FLOW_IMAGE_THINKING_LEVELS = ['low', 'medium', 'high'] as const;
export type FlowImageThinkingLevel = typeof FLOW_IMAGE_THINKING_LEVELS[number];
export const DEFAULT_FLOW_IMAGE_THINKING_LEVEL: FlowImageThinkingLevel = 'high';

export const FLOW_IMAGE_THINKING_LABELS: Record<FlowImageThinkingLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
};

export function getFlowImageThinkingLevel(value: unknown): FlowImageThinkingLevel {
  if (typeof value !== 'string') return DEFAULT_FLOW_IMAGE_THINKING_LEVEL;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'low' || normalized === '低') return 'low';
  if (normalized === 'medium' || normalized === '中') return 'medium';
  if (normalized === 'high' || normalized === '高') return 'high';
  return DEFAULT_FLOW_IMAGE_THINKING_LEVEL;
}

export const FLOW_IMAGE_DOWNLOAD_RESOLUTIONS = ['1K', '2K', '4K'] as const;
export type FlowImageDownloadResolution = typeof FLOW_IMAGE_DOWNLOAD_RESOLUTIONS[number];
export const DEFAULT_FLOW_IMAGE_DOWNLOAD_RESOLUTION: FlowImageDownloadResolution = '2K';

export function getFlowImageDownloadResolution(value: unknown): FlowImageDownloadResolution {
  if (typeof value !== 'string') return DEFAULT_FLOW_IMAGE_DOWNLOAD_RESOLUTION;
  return (
    FLOW_IMAGE_DOWNLOAD_RESOLUTIONS.find(
      (option) => option.toLowerCase() === value.trim().toLowerCase()
    ) || DEFAULT_FLOW_IMAGE_DOWNLOAD_RESOLUTION
  );
}

export function matchesFlowImageDownloadOption(
  label: string,
  resolution: FlowImageDownloadResolution
): boolean {
  const text = label.normalize('NFKC');
  if (/\b(?:upgrade|subscribe)\b|升级套餐|订阅|訂閱/i.test(text)) return false;
  switch (resolution) {
    case '1K':
      return /\b1\s*k\b|原始尺寸|原图|original/i.test(text);
    case '2K':
      return /\b2\s*k\b/i.test(text);
    case '4K':
      return /\b4\s*k\b/i.test(text);
  }
}

export const FLOW_IMAGE_OUTPUT_COUNTS = [1, 2, 3, 4] as const;
export type FlowImageOutputCount = typeof FLOW_IMAGE_OUTPUT_COUNTS[number];

export function normalizeFlowImageOutputCount(value: unknown): FlowImageOutputCount {
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed) || parsed <= 1) return 1;
  if (parsed === 2) return 2;
  if (parsed === 3) return 3;
  return 4;
}

export function isFlowImageFilename(file: unknown): boolean {
  if (typeof file !== 'string') return false;
  const trimmed = file.trim().toLowerCase();
  return /\.(png|jpe?g|webp)(?:$|[?#])/.test(trimmed) || trimmed.includes('flow_image_');
}
