// A bare acknowledgement, quoted instructions or a Slack edit must not authorize work.
export type Source = { id: string; channel: string; ts: string; root: string; owner: string; text: string };

export function command(body: any, cfg: { team: string; user: string; botUser?: string }): Source | null {
  const e = body?.event;
  if (!cfg.botUser || !cfg.user || !cfg.team || body?.type !== 'event_callback' ||
      body.team_id !== cfg.team || body.is_ext_shared_channel ||
      !['message', 'app_mention'].includes(e?.type) || e.user !== cfg.user ||
      e.bot_id || e.app_id || e.bot_profile || e.subtype || e.hidden || e.edited ||
      !/^[CG][A-Z0-9]+$/.test(e.channel) || typeof e.text !== 'string' ||
      ![e.ts, e.thread_ts || e.ts].every(t => /^\d{10}\.\d{6}$/.test(t))) return null;
  const parts = e.text.trim().match(/^<@([UW][A-Z0-9]+)(?:\|[^>]+)?>[\s，,:：]*帮我处理一下([\s，,:：。！!][\s\S]*)?$/);
  if (!parts || parts[1] !== cfg.botUser || e.text.length > 2500) return null;
  return { id: e.channel + '-' + e.ts, channel: e.channel, ts: e.ts, root: e.thread_ts || e.ts,
    owner: cfg.user, text: e.text };
}

export function engineering(text: string) {
  return /\b(?:MER|CS|BD|BUG|ENG)-\d+\b|github\.com\/[^/]+\/[^/]+\/(?:pull|issues)\/\d+|\b(?:bug|fix|PR|E2E|API|K8s|SQL|T2|Sentry|Datadog|debug|regression|deploy|implementation)\b|代码|开发|研发|技术方案|报错|故障|复现|回归|修复|接口|后端|前端|测试用例|数据库|排查|线上异常|单测|日志|构建失败|崩溃|无法登录|闪退/i.test(text);
}
