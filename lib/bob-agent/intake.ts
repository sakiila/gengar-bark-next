export function getPilotConfig() {
  const { BOB_AGENT_TEAM_ID: team, BOB_AGENT_CHANNEL_ID: channel,
    BOB_AGENT_USER_ID: user, BOB_AGENT_WORKER_TOKEN: token, BOB_AGENT_BOT_USER_ID: botUser,
    BOB_AGENT_USERGROUP_IDS: usergroupIds, BOB_AGENT_REPAIR_REPO: repairRepo } = process.env;
  if (!team || !channel || !user || !token || token.length < 32) return null;
  return { team, channel, user, token, botUser, shadow: process.env.BOB_AGENT_SHADOW === '1',
    repairRepo: /^[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*$/i.test(repairRepo ?? '') ? repairRepo : undefined,
    usergroups: new Set(usergroupIds?.split(/[\s,]+/).filter(id => /^S[A-Z0-9]+$/.test(id))) };
}

export interface MentionJob {
  id: string;
  channel: string;
  requester?: string;
  threadTs: string;
  messageTs: string;
  text: string;
  originalText?: string;
  shadow?: true;
  shadowReader?: string;
  shadowFollowUp?: { dmChannel: string; dmThreadTs: string; previousDraft: string };
  repair?: { repo: string };
  intent?: 'pr_review' | 'cs_ticket' | 'investigation';
  recheck?: { replyTs: string; previousAnswer: string };
}

const slackTimestamp = /^\d+\.\d+$/;
const userMention = /<@([UW][A-Z0-9]+)(?:\|[^>]+)?>/g;
const groupMention = /<!subteam\^(S[A-Z0-9]+)(?:\|[^>]+)?>/g;
const pullLink = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?=[/?#\s>|)]|$)/i;
const reviewPrompt = /(?:\breview\b|\bapprove\b|代码审查|审[核查]|\ba\s*(?:一下|下))/i;
const investigatePrompt = /(?:查|排查|核对|定位|复现|分析|帮(?:我|忙)?看|看.{0,5}(?:原因|为什么)|\binvestigate\b|\bcheck\b)/i;
const investigationClue = /(?:报错|失败|异常|超时|不生效|打不开|丢失|不同步|没收到|日志|datadog|sentry|\b(?:trace|request|business|order|appointment)\s*id\b|\b[A-Z][A-Z0-9]+-[1-9]\d*\b)/i;

export async function getMentionJob(payload: any, config: NonNullable<ReturnType<typeof getPilotConfig>>,
  groupContainsBob: (groupId: string) => Promise<boolean> = async () => false): Promise<MentionJob | null> {
  const event = payload.event;
  if (payload.type !== 'event_callback' || payload.team_id !== config.team ||
      payload.is_ext_shared_channel || !['message', 'app_mention'].includes(event?.type) ||
      (config.shadow
        ? (!/^[CG][A-Z0-9]+$/.test(event.channel ?? '') ||
          (event.type === 'message' && !['channel', 'group'].includes(event.channel_type)) ||
          event.user === config.user || event.user === config.botUser)
        : ((event.type === 'message' && event.channel_type !== 'group') || event.channel !== config.channel)) ||
      typeof event.user !== 'string' || !/^[UW][A-Z0-9]+$/.test(event.user) ||
      event.bot_id || event.bot_profile || event.app_id || event.hidden || event.subtype ||
      typeof event.text !== 'string' || !slackTimestamp.test(event.ts) ||
      !/^Ev[A-Z0-9]+$/i.test(payload.event_id ?? '')) return null;

  const visibleText: string = event.text.replace(/```[\s\S]*?```|`[^`\n]*`/g, '')
    .split('\n').filter((line: string) => !/^\s*(?:>|&gt;)/.test(line)).join('\n');
  const users = Array.from(visibleText.matchAll(userMention), ([, id]) => id);
  if (config.shadow && !users.some(user => user === config.user || user === config.botUser)) return null;
  // Only a signed, internal user subscription for this owner can enable personal reads.
  const ownerEvent = config.shadow && event.type === 'message' && payload.is_ext_shared_channel === false &&
    users.includes(config.user) && Array.isArray(payload.authorizations) &&
    payload.authorizations.some((auth: any) => auth?.is_bot === false && auth.user_id === config.user &&
      auth.team_id === config.team);
  const groups = Array.from(new Set(Array.from(visibleText.matchAll(groupMention), ([, id]) => id))).slice(0, 8);
  const request = visibleText.replace(userMention, '').replace(groupMention, '').trim()
    .replace(/^本地测试[\s:：]*/, '').trim();
  if (!config.shadow && (!request || /^(?:(?:fyi|cc|thanks|thank you)\b|仅供参考|仅同步|同步(?:一下|下)|抄送|供知悉|知会|周知)/i.test(request) ||
      /(?:先)?不用(?:回复|处理|跟进|看)|\bno action (?:needed|required)\b/i.test(request))) return null;

  let intent: MentionJob['intent'];
  if (pullLink.test(request) || (reviewPrompt.test(request) && /\bPR\b|\bpull request\b|代码/i.test(request))) {
    intent = 'pr_review';
  } else if (/\bCS-[1-9]\d*\b/i.test(request) ||
      (investigatePrompt.test(request) && /\bCS\b.{0,12}(?:ticket|工单)|(?:ticket|工单).{0,12}\bCS\b/i.test(request))) {
    intent = 'cs_ticket';
  } else if (investigatePrompt.test(request) &&
      (investigationClue.test(request) || /排查|定位|调查|\binvestigate\b/.test(request))) {
    intent = 'investigation';
  } else if (!config.shadow) return null;

  const direct = users.includes(config.user) || (config.botUser ? users.includes(config.botUser) :
    event.type === 'app_mention' && users.length > 0);
  if (!config.shadow && !direct && !groups.some(id => config.usergroups.has(id))) {
    if (!(await Promise.all(groups.map(groupContainsBob))).includes(true)) return null;
  }

  return {
    // Slack can emit both message.groups and app_mention for a single message.
    id: `Ev${event.channel}M${event.ts.replace('.', '')}`,
    channel: event.channel,
    requester: event.user,
    threadTs: slackTimestamp.test(event.thread_ts) ? event.thread_ts : event.ts,
    messageTs: event.ts,
    text: event.text.slice(0, 4000),
    intent,
    ...(config.shadow ? { shadow: true as const } : {}),
    ...(ownerEvent ? { shadowReader: config.user } : {}),
    ...(event.text.length > 4000 ? { originalText: event.text.slice(0, 40000) } : {}),
  };
}
