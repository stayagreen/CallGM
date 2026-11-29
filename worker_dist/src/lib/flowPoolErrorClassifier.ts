export type FlowPoolErrorCategory =
  | 'AUTH_REQUIRED'
  | 'OUT_OF_CREDITS'
  | 'RATE_LIMITED'
  | 'POLICY_BLOCKED'
  | 'TRANSIENT';

export type FlowPoolState =
  | 'online'
  | 'busy'
  | 'cooling'
  | 'need_auth'
  | 'low_credits'
  | 'disabled'
  | 'offline';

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

export function classifyFlowError(message?: string | null): FlowErrorClassification {
  const text = String(message || '').trim();
  const lower = text.toLowerCase();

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

  // 5. Transient node / network / browser / download error — Failover to another VM
  return {
    category: 'TRANSIENT',
    shortLabel: '节点异常',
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
