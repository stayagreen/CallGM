export type FlowPoolErrorCategory =
  | 'AUTH_REQUIRED'
  | 'OUT_OF_CREDITS'
  | 'RATE_LIMITED'
  | 'POLICY_BLOCKED'
  | 'TRANSIENT';

export type FlowPoolState =
  | 'online'
  | 'busy'
  | 'recovering'
  | 'cooling'
  | 'need_auth'
  | 'low_credits'
  | 'disabled'
  | 'offline';

export type FlowExecutionStage = 'pre_submit' | 'generating' | 'downloading';

export interface AiVideoSelfHealConfig {
  aiVideoMaxAutoRetries: number;
  aiVideoAutoRestartBrowser: boolean;
  aiVideoIdleRestartThreshold: number;
}

export const DEFAULT_AI_VIDEO_SELF_HEAL_CONFIG: AiVideoSelfHealConfig = {
  aiVideoMaxAutoRetries: 2,
  aiVideoAutoRestartBrowser: true,
  aiVideoIdleRestartThreshold: 40
};

export function normalizeSelfHealConfig(raw?: Record<string, any> | null): AiVideoSelfHealConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawRetries = Number(src.aiVideoMaxAutoRetries);
  const aiVideoMaxAutoRetries = Number.isFinite(rawRetries)
    ? Math.max(0, Math.min(5, Math.floor(rawRetries)))
    : DEFAULT_AI_VIDEO_SELF_HEAL_CONFIG.aiVideoMaxAutoRetries;

  const aiVideoAutoRestartBrowser =
    typeof src.aiVideoAutoRestartBrowser === 'boolean'
      ? src.aiVideoAutoRestartBrowser
      : DEFAULT_AI_VIDEO_SELF_HEAL_CONFIG.aiVideoAutoRestartBrowser;

  const rawIdleThreshold = Number(src.aiVideoIdleRestartThreshold);
  const aiVideoIdleRestartThreshold = Number.isFinite(rawIdleThreshold)
    ? Math.max(0, Math.min(500, Math.floor(rawIdleThreshold)))
    : DEFAULT_AI_VIDEO_SELF_HEAL_CONFIG.aiVideoIdleRestartThreshold;

  return {
    aiVideoMaxAutoRetries,
    aiVideoAutoRestartBrowser,
    aiVideoIdleRestartThreshold
  };
}

export interface FailoverLogEntry {
  workerId: string;
  workerName: string;
  status: 'failed' | 'completed';
  category?: FlowPoolErrorCategory;
  reason?: string;
  at: number;
}

export interface FlowErrorClassification {
  category: FlowPoolErrorCategory;
  shortLabel: string;
  shouldFailover: boolean;
}

export function isCdpOrBrowserCrashError(message?: string | null): boolean {
  const text = String(message || '').trim();
  if (!text) return false;
  return /websocket|econnrefused|econnreset|socket\s+hang\s+up|target\s+closed|session\s+closed|browser\s+has\s+been\s+closed|not\s+opened|protocol\s+error|cannot\s+connect|cdp|无法启动受控\s*chrome|浏览器断开|连接中断|客户端节点已重启|页面已崩溃|aw,?\s*snap|disconnected/i.test(
    text
  );
}

export function isFlowUnusualActivityError(message?: string | null): boolean {
  const text = String(message || '').trim();
  if (!text) return false;
  return /异常活动|異常活動|修改页面的浏览器扩展|修改頁面的瀏覽器擴充|浏览器扩展程序可能会导致问题|unusual\s+activity|browser\s+extensions?\s+that\s+modify|suspicious\s+activity/i.test(
    text
  );
}

export function classifyFlowError(message?: string | null): FlowErrorClassification {
  const text = String(message || '').trim();
  const lower = text.toLowerCase();

  // 0. Internal DOM / card-tracking / UI-click errors are NEVER real account auth/credit/rate-limit faults
  if (
    /已从页面消失|未在页面追踪到|未检测到新的\s*Flow\s*任务卡片|未找到该任务的\s*Flow\s*卡片|未能定位|未能读取已生成的|按钮.*不可点击|渲染轮询与浏览器连接中断|下载超时/i.test(
      text
    )
  ) {
    return {
      category: 'TRANSIENT',
      shortLabel: isCdpOrBrowserCrashError(text) ? '浏览器异常' : '页面追踪异常',
      shouldFailover: true
    };
  }

  // 0.5 Unusual activity / browser extension risk control (after Tier 1 tab-recycle still fails, cool down & failover)
  if (isFlowUnusualActivityError(text)) {
    return {
      category: 'RATE_LIMITED',
      shortLabel: '触发风控',
      shouldFailover: true
    };
  }

  // 1. Content / Safety Policy violations — NEVER failover across accounts
  if (
    /policy|safety|guideline|violat|prohibit|inappropriate|harmful|nsfw|sexual|copyright|trademark|content\s+block|unable\s+to\s+generate|can'?t\s+generate\s+this|blocked\s+by|违规|敏感|政策|安全审核|不符合|禁止生成|版权|内容受限/i.test(
      text
    )
  ) {
    return {
      category: 'POLICY_BLOCKED',
      shortLabel: '内容受限',
      shouldFailover: false
    };
  }

  // 2. Auth / Login / Captcha issues — Mark node need_auth & failover
  if (
    /accounts\.google|sign\s*in|log\s*in|login|unauthenticated|session\s+expired|recaptcha|captcha|verify\s+it'?s\s+you|human\s+verification|not\s+logged\s+in|未登录|重新登录|登录失效|登录过期|人机验证|验证码|身份验证|需要验证/i.test(
      text
    )
  ) {
    return {
      category: 'AUTH_REQUIRED',
      shortLabel: '需登录/验证',
      shouldFailover: true
    };
  }

  // 3. Credits / Quota exhausted — Mark node low_credits & failover
  if (
    /out\s+of\s+credit|insufficient\s+credit|no\s+credit|not\s+enough\s+credit|credits?\s+exhausted|credit\s+balance|quota\s+exceeded|monthly\s+limit|daily\s+limit|upgrade\s+plan|积分不足|点数不足|额度不足|余额不足|点数耗尽|积分耗尽/i.test(
      text
    )
  ) {
    return {
      category: 'OUT_OF_CREDITS',
      shortLabel: '积分不足',
      shouldFailover: true
    };
  }

  // 4. Rate limit / Throttling — Cool down node & failover
  if (
    /rate\s*limit|too\s+many\s+request|429|try\s+again\s+later|temporarily\s+unavailable|high\s+demand|server\s+busy|throttl|限流|频率过高|请求过于频繁|稍后再试|系统繁忙/i.test(
      lower
    )
  ) {
    return {
      category: 'RATE_LIMITED',
      shortLabel: '触发限流',
      shouldFailover: true
    };
  }

  // 5. Transient node / network / browser / download error — Eligible for self-healing & failover
  return {
    category: 'TRANSIENT',
    shortLabel: isCdpOrBrowserCrashError(text) ? '浏览器异常' : '节点异常',
    shouldFailover: true
  };
}

export function sanitizePoolGroup(raw: unknown, allowAll = false): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return 'default';
  if (allowAll && s.toLowerCase() === 'all') return 'all';
  const cleaned = s.replace(/[^\w\u4e00-\u9fa5-]/g, '').slice(0, 32);
  return cleaned || 'default';
}

export function getTodayDateKey(): string {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}
