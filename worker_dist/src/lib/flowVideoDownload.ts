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
