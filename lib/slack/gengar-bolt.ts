import { answerBlocks, withMarkdown } from './ai-markdown';
import { App, LogLevel } from '@slack/bolt';
import { ChannelService } from '../database/services/channel.service';
import { Channel } from '@/lib/database/entities/Channel';
import { BuildRecordService } from '@/lib/database/services/build-record.service';
import { convertToDate } from '@/lib/utils/time-utils';
import { getAllUser } from '@/lib/database/supabase';
import pLimit from 'p-limit';
import { chunk } from 'lodash';

// Initialize the Slack Bolt app with more configuration options
const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  logLevel: LogLevel.DEBUG,
});

// Initialize different WebClients for different token types
const botClient = app.client;

/**
 * Base message sender function
 * @param params - Message parameters
 * @param client - WebClient instance to use
 */
async function sendMessage(params: any) {
  try {
    return await botClient.chat.postMessage(params);
  } catch (error) {
    console.error('Error sending message:', error);
    throw error;
  }
}

/**
 * 发送带有自定义图标和用户名的消息
 * @param params - 消息参数
 * @param iconUrl - 自定义图标 URL
 * @param username - 自定义用户名
 */
export async function sendMessageWithCustomization(params: any, iconUrl?: string, username?: string) {
  try {
    return await botClient.chat.postMessage({
      ...params,
      icon_url: iconUrl,
      username: username,
    });
  } catch (error) {
    console.error('Error sending customized message:', error);
    throw error;
  }
}

/**
 * Send a simple text message
 * @param channel - Channel or user ID
 * @param thread_ts - Thread timestamp to reply in thread. If not provided, sends as a new message
 * @param text - Message text
 */
export async function postMessage(channel: string, thread_ts: string, text: string) {
  if (!thread_ts || thread_ts.length === 0) {
    return sendMessage({ channel, text });
  }
  return sendMessage({ channel, thread_ts, text });
}

export async function postMessageProdByAnon(thread_ts: string, text: string) {
  await postMessageByAnon(process.env.PROD_CHANNEL as string, thread_ts, text);
}

export async function postMessageByAnon(channel: string, thread_ts: string, text: string) {
  if (!thread_ts || thread_ts.length === 0) {
    return sendMessageWithCustomization({
      channel,
      text,
    }, 'https://ca.slack-edge.com/T011CF3CMJN-U03JFM4M82C-b91caa2d5299-512', 'Petar');
  }
  return sendMessageWithCustomization({
    channel,
    thread_ts,
    text,
  }, 'https://ca.slack-edge.com/T011CF3CMJN-U03JFM4M82C-b91caa2d5299-512', 'Petar');
}

/**
 * Send a message with blocks
 * @param channel - Channel or user ID
 * @param thread_ts - Thread timestamp to reply in thread. If not provided, sends as a new message
 * @param blocks - Message blocks
 */
export async function postBlockMessage(channel: string, thread_ts: string, blocks: any[], text?: string) {
  return sendMessage({ channel, blocks, ...(thread_ts ? { thread_ts } : {}), ...(text ? {
    text, mrkdwn: false, unfurl_links: false, unfurl_media: false,
  } : {}) });
}

export async function updateBlockMessage(channel: string, ts: string, blocks: any[], text: string) {
  return botClient.chat.update({ channel, ts, blocks, text });
}

export async function acknowledgeMention(channel: string, timestamp: string) {
  try {
    await botClient.reactions.add({ channel, timestamp, name: 'eyes' });
  } catch (error) {
    if ((error as { data?: { error?: string } }).data?.error !== 'already_reacted') throw error;
  }
}

const usergroupCache = new Map<string, { users: Set<string>; expires: number }>();
let usergroupsUnavailableUntil = 0;

export async function slackGroupIncludesUser(groupId: string, userId: string) {
  const now = Date.now();
  const cached = usergroupCache.get(groupId);
  if (cached && cached.expires > now) return cached.users.has(userId);
  if (usergroupsUnavailableUntil > now) return false;
  try {
    const url = new URL('https://slack.com/api/usergroups.users.list');
    url.searchParams.set('usergroup', groupId);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
      signal: AbortSignal.timeout(1100),
    });
    const result = await response.json();
    if (result.error === 'missing_scope') usergroupsUnavailableUntil = now + 5 * 60_000;
    if (!result.ok || !Array.isArray(result.users)) return false;
    const users = new Set<string>(result.users);
    usergroupCache.set(groupId, { users, expires: now + 60_000 });
    return users.has(userId);
  } catch {
    return false;
  }
}

/**
 * Look up user by email
 * @param email - Email address
 */
export async function lookupUserByEmail(email: string): Promise<string> {
  try {
    const result = await app.client.users.lookupByEmail({ email });
    return result.user?.id || 'unknown';
  } catch (error) {
    console.error('Error looking up user:', error);
    return 'unknown';
  }
}

/**
 * Get user information
 * @param user - User ID
 */
export async function getUserInfo(user: string): Promise<string> {
  try {
    const result = await app.client.users.info({ user });
    return result.user?.name || 'unknown';
  } catch (error) {
    console.error('Error getting user info:', error);
    return 'unknown';
  }
}

/**
 * Delete a message
 * @param channel - Channel ID
 * @param ts - Message timestamp
 */
export async function deleteMessage(channel: string, ts: string) {
  try {
    await app.client.chat.delete({ channel, ts });
  } catch (error) {
    console.error('Error deleting message:', error);
    throw error;
  }
}

/**
 * Get thread replies
 * @param channel - Channel ID
 * @param ts - Thread timestamp
 */
export async function getThreadReplies(channel: string, ts: string) {
  try {
    const result = await app.client.conversations.replies({
      channel,
      ts,
      inclusive: true,
    });
    return result.messages || 'unknown';
  } catch (error) {
    console.error('Error getting replies:', error);
    return 'unknown';
  }
}

export async function getThreadMessage(channel: string, threadTs: string, messageTs: string) {
  const result = await botClient.conversations.replies({
    channel, ts: threadTs, oldest: messageTs, latest: messageTs, inclusive: true, limit: 2,
  });
  return result.messages?.find((message) => message.ts === messageTs)?.text;
}

export async function canShareShadowDraft(channel: string, user: string) {
  const { channel: conversation } = await botClient.conversations.info({ channel });
  if (!conversation?.is_member || conversation.is_ext_shared || conversation.is_pending_ext_shared ||
      conversation.is_im || conversation.is_mpim) return false;
  let cursor: string | undefined;
  do {
    const page = await botClient.conversations.members({ channel, cursor, limit: 200 });
    if (page.members?.includes(user)) return true;
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  return false;
}

export async function isOwnerBotDm(user: string, channel: string) {
  const conversation = await botClient.conversations.open({ users: user });
  return channel.startsWith('D') && conversation.channel?.id === channel;
}

export async function sendRepairDm(user: string, channel: string, threadTs: string, reply: string, prUrl?: string) {
  if (!await isOwnerBotDm(user, channel)) throw new Error('Repair results must stay in the original DM');
  return withMarkdown(rich => botClient.chat.postMessage({
    channel, thread_ts: threadTs, reply_broadcast: false, text: 'Gengar PR 结果',
    unfurl_links: false, unfurl_media: false,
    blocks: [
      ...answerBlocks([reply], rich),
      ...(prUrl ? [{ type: 'section' as const, text: { type: 'mrkdwn' as const, text: `<${prUrl}|打开 Draft PR>` } }] : []),
    ],
  }));
}

export async function getInvestigationDmThread(user: string, channel: string, ts: string, before: string) {
  if (!await isOwnerBotDm(user, channel)) return [];

  const messages = [];
  let cursor: string | undefined;
  do {
    const page = await botClient.conversations.replies({ channel, ts, latest: before, cursor });
    messages.push(...(page.messages ?? []));
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  return messages;
}

export async function sendInvestigationDm(user: string, sourceUrl: string, sections: string[], shadow = false,
  destination?: { dmChannel: string; dmThreadTs: string }, ownerRead = false, controls: any[] = []) {
  const conversation = await botClient.conversations.open({ users: user });
  const channel = conversation.channel?.id;
  if (!channel?.startsWith('D')) throw new Error('Slack did not return a direct conversation');
  if (destination && channel !== destination.dmChannel) throw new Error('Investigations must stay in the original DM');

  return withMarkdown(rich => botClient.chat.postMessage({
    channel,
    ...(destination ? { thread_ts: destination.dmThreadTs, reply_broadcast: false } : {}),
    text: controls.length ? 'Gengar 回复草稿' : shadow ? 'Gengar 模拟回复' : 'Gengar 调查结果',
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: 'section', ...(ownerRead ? { block_id: 'shadow_owner_source' } : {}),
        text: { type: 'mrkdwn', text: `<${sourceUrl}|${shadow ? '查看原 thread' : '查看原 Slack 消息'}>` } },
      ...answerBlocks(sections, rich),
      ...controls,
    ],
  }));
}

export async function sendHandoffDm(user: string, originalUrl: string, threadUrl: string, original: string, answer: string) {
  const conversation = await botClient.conversations.open({ users: user });
  const channel = conversation.channel?.id;
  if (!channel?.startsWith('D')) return false;

  const originalBlocks: { type: string; text: { type: string; text: string } }[] = [];
  const characters = Array.from(original);
  for (let offset = 0; offset < characters.length; offset += 1400) {
    originalBlocks.push({
      type: 'section',
      text: { type: 'plain_text', text: characters.slice(offset, offset + 1400).join('') },
    });
  }
  const result = await withMarkdown(async rich => {
    const response = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel, text: '请求人工跟进', unfurl_links: false, unfurl_media: false,
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `*请求人工跟进*\n<${originalUrl}|原消息> · <${threadUrl}|打开 thread>` } },
          { type: 'context', elements: [{ type: 'plain_text', text: '原消息' }] },
          ...originalBlocks,
          ...answerBlocks([`AI 回复\n${answer}`], rich),
        ],
      }),
    });
    if (response.status === 429) return { ok: false };
    if (!response.ok) throw new Error('Slack DM status could not be confirmed');
    const { ok, error } = await response.json();
    if (typeof ok !== 'boolean') throw new Error('Slack DM result could not be confirmed');
    return { ok, error };
  });
  return result.ok;
}

/**
 * Reply to a thread
 * @param channel - Channel ID
 * @param thread_ts - Parent message timestamp
 * @param text - Reply text
 */
export async function replyToThread(channel: string, thread_ts: string, text: string) {
  return sendMessage({
    channel,
    thread_ts,
    text,
    blocks: [{
      type: 'section',
      text: {
        type: 'mrkdwn',
        text,
      },
    }],
  });
}

/**
 * Set suggested prompts for assistant
 * @param channel_id - Channel ID
 * @param thread_ts - Thread timestamp
 */
export async function setDefaultSuggestedPrompts(channel_id: string, thread_ts: string) {
  try {

    await app.client.assistant.threads.setSuggestedPrompts({
      channel_id,
      thread_ts,
      title: 'Welcome buddy. What can I do for you today?',
      prompts: [
        {
          title: 'Who are you',
          message: 'Who are you?',
        },
        {
          title: 'Generate ideas',
          message: 'Pretend you are a marketing associate and you need new ideas for an enterprise productivity feature. Generate 10 ideas for a new feature launch.',
        },
        {
          title: 'Describe how AI works',
          message: 'How does artificial intelligence work?',
        },
      ],
    });
  } catch (error) {
    console.error('Error setting prompts:', error);
    throw error;
  }
}

/**
 * get all conversations list channel for who used gengar bark
 */
export async function conversationsListForIm() {
  try {
    const { ok, channels, error } = await botClient.conversations.list({ limit: 1000, types: 'im' });

    if (!ok) {
      console.error('Error getting conversations list:', error);
      throw new Error(error);
    }

    const allUsers = await getAllUser();
    if (!allUsers) {
      throw new Error('Failed to retrieve users');
    }
    const userMap = new Map(allUsers.map(user => [user.user_id, user]));

    // Save channels to database
    const channelService = await ChannelService.getInstance();

    // Create array of promises
    const channelPromises = channels?.map(async channel => {
      if (!channel.id) {
        console.error('Channel ID is missing:', channel);
        return null;
      }

      return {
        channel_id: channel.id,
        created_at: channel.created ? new Date(channel.created * 1000) : new Date(),
        is_archived: channel.is_archived || false,
        user_id: channel.user,
        is_im: channel.is_im || false,
        context_team_id: channel.context_team_id,
        is_user_deleted: channel.is_user_deleted || false,
        email: userMap.get(channel.user)?.email || '',
      };
    }) || [];

    // Wait for all promises to resolve and filter out null values
    const channelDOs = (await Promise.all(channelPromises)).filter((channel): channel is Channel =>
      channel !== null && channel.channel_id !== undefined,
    );

    if (channelDOs.length > 0) {
      await channelService.saveChannels(channelDOs);
      console.log('Conversations list:', channelDOs);
    } else {
      console.log('No valid channels to save');
    }

  } catch (error) {
    console.error('Error getting conversations list:', error);
    throw error;
  }
}

interface SlackMessage {
  type?: string;
  subtype?: string;
  text?: string;
  user?: string;
  ts?: string;
}

const MOEGO_REGEX = /moego/i;

function isValidMessage(message: SlackMessage): boolean {
  return !message.subtype &&
    message.type === 'message' &&
    message.text != null &&
    message.user != null &&
    MOEGO_REGEX.test(message.text);
}

// Add rate limiting configuration
const CHANNEL_BATCH_SIZE = 10;
const MESSAGE_BATCH_SIZE = 2000;
const CONCURRENT_CHANNEL_LIMIT = 3;
const MESSAGES_PER_REQUEST = 1000;

async function importConversationsHistory(
  channel: Channel,
  initialCursor?: string,
  maxRetries: number = 3,
): Promise<any[]> {
  const accumulator: any[] = [];
  let cursor = initialCursor;

  while (true) {
    let retries = 0;
    let success = false;
    let response;

    while (retries < maxRetries && !success) {
      try {
        response = await botClient.conversations.history({
          channel: channel.channel_id,
          limit: MESSAGES_PER_REQUEST,
          cursor,
        });
        success = true;
      } catch (error) {
        retries++;
        console.error(`Attempt ${retries} failed for channel ${channel.channel_id}:`, error);
        if (retries === maxRetries) throw error;
        // 指数退避
        await new Promise(resolve => setTimeout(resolve, Math.pow(2, retries) * 1000));
      }
    }

    if (!response?.ok) {
      throw new Error(response?.error || 'Failed to fetch messages');
    }

    const validMessages = (response.messages || [])
    .filter(isValidMessage)
    .map(msg => ({
      text: msg.text!,
      user_id: channel.user_id,
      created_at: convertToDate(msg.ts!),
      ...BuildRecordService.extractInfo(msg.text!) || {
        result: '',
        duration: '',
        repository: '',
        branch: '',
        sequence: '',
      },
      email: channel.email,
    }));

    accumulator.push(...validMessages);

    if (!response.response_metadata?.next_cursor) {
      break;
    }

    cursor = response.response_metadata.next_cursor;
    // 添加延迟以遵守速率限制
    await new Promise(resolve => setTimeout(resolve, 200));
  }

  return accumulator;
}

async function processChannelBatch(channels: Channel[]): Promise<void> {
  const buildRecordService = await BuildRecordService.getInstance();
  const limit = pLimit(CONCURRENT_CHANNEL_LIMIT);

  const channelPromises = channels.map(channel =>
    limit(async () => {
      console.log(`Processing channel: ${channel.channel_id}`);
      try {
        const messages = await importConversationsHistory(channel);

        // 分批处理消息
        const messageBatches = chunk(messages, MESSAGE_BATCH_SIZE);
        for (const batch of messageBatches) {
          await buildRecordService.batchCreate(batch);
          console.log(`Inserted ${batch.length} messages for channel ${channel.channel_id}`);
        }
      } catch (error) {
        console.error(`Error processing channel ${channel.channel_id}:`, error);
      }
    }),
  );

  await Promise.all(channelPromises);
}

function logMemoryUsage() {
  const used = process.memoryUsage();
  console.log('Memory usage:');
  // 明确指定 NodeJS.MemoryUsage 的键
  const metrics: Array<keyof NodeJS.MemoryUsage> = ['heapTotal', 'heapUsed', 'external', 'rss'];
  metrics.forEach(key => {
    console.log(`${key}: ${Math.round(used[key] / 1024 / 1024 * 100) / 100} MB`);
  });
}

export async function dataImport(timeoutMinutes: number = 30) {
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('Data import timeout')), timeoutMinutes * 60 * 1000);
  });

  try {
    await Promise.race([
      (async () => {
        logMemoryUsage();
        const startTime = Date.now();
        const channelService = await ChannelService.getInstance();
        const channels = await channelService.findAll();

        console.log(`Starting import for ${channels.length} channels at ${new Date().toISOString()}`);
        let processedChannels = 0;
        let totalMessages = 0;

        const channelBatches = chunk(channels, CHANNEL_BATCH_SIZE);

        for (let i = 0; i < channelBatches.length; i++) {
          logMemoryUsage();
          const batchStartTime = Date.now();
          console.log(`Processing batch ${i + 1}/${channelBatches.length}`);

          await processChannelBatch(channelBatches[i]);
          processedChannels += channelBatches[i].length;

          const batchDuration = (Date.now() - batchStartTime) / 1000;
          console.log(`Batch ${i + 1} completed in ${batchDuration}s. Progress: ${processedChannels}/${channels.length} channels`);

          if (i < channelBatches.length - 1) {
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
        }

        const totalDuration = (Date.now() - startTime) / 1000;
        console.log(`Import completed in ${totalDuration}s. Processed ${processedChannels} channels and ${totalMessages} messages`);
      })(),
      timeout,
    ]);
  } catch (err: unknown) {
    logMemoryUsage();
    // 类型守卫确保错误处理的类型安全
    if (err instanceof Error) {
      if (err.message === 'Data import timeout') {
        console.error(`Import timed out after ${timeoutMinutes} minutes`);
      } else {
        console.error('Error in data import:', err);
      }
    } else {
      console.error('Unknown error in data import:', err);
    }
    throw err;
  }
}

export async function scheduleMessage(channel: string, text: string, blocks: any[], post_at: number) {
  try {
    const result = await botClient.chat.scheduleMessage({
      channel,
      blocks,
      text,
      post_at,
    });
    return result || 'unknown';
  } catch (error) {
    console.error('Error getting replies:', error);
    return 'unknown';
  }
}

export async function deleteScheduledMessages(channel: string, scheduled_message_id: string) {
  try {
    const result = await botClient.chat.deleteScheduledMessage({
      channel,
      scheduled_message_id,
    });
    return result.ok || 'unknown';
  } catch (error) {
    console.error('Error getting replies:', error);
    return 'unknown';
  }
}

export async function getConversationsInfo(channel: string) {
  try {
    const result = await botClient.conversations.info({
      channel,
    });
    return result.channel || 'unknown';
  } catch (error) {
    console.error('Error getting replies:', error);
    return 'unknown';
  }
}

/**
 * Publish a view to App Home
 * @param userId - User ID
 * @param view - View object
 */
export async function publishView(userId: string, view: any) {
  try {
    return await botClient.views.publish({
      user_id: userId,
      view,
    });
  } catch (error) {
    console.error('Error publishing view:', error);
    throw error;
  }
}

/**
 * Open a modal view
 * @param triggerId - Trigger ID from interaction
 * @param view - View object
 */
export async function openView(triggerId: string, view: any) {
  try {
    return await botClient.views.open({
      trigger_id: triggerId,
      view,
    });
  } catch (error) {
    console.error('Error opening view:', error);
    throw error;
  }
}

/**
 * Update a modal view
 * @param viewId - View ID to update
 * @param view - New view object
 */
export async function updateView(viewId: string, view: any) {
  try {
    return await botClient.views.update({
      view_id: viewId,
      view,
    });
  } catch (error) {
    console.error('Error updating view:', error);
    throw error;
  }
}

/**
 * Send an ephemeral message (only visible to the specified user)
 * @param channel - Channel ID or user ID for DM
 * @param userId - User ID who will see the message
 * @param text - Message text
 * @param blocks - Optional message blocks
 * @param threadTs - Optional timestamp of an existing thread's parent
 */
export async function postEphemeralMessage(
  channel: string,
  userId: string,
  text: string,
  blocks?: any[],
  threadTs?: string
) {
  try {
    const params: any = {
      channel,
      user: userId,
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    };
    if (blocks) {
      params.blocks = blocks;
    }
    return await botClient.chat.postEphemeral(params);
  } catch (error) {
    console.error('Error sending ephemeral message:', error);
    throw error;
  }
}


