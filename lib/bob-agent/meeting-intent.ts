// Only convert explicit scheduling requests. Never infer attendees from the
// channel, thread, display names or the output of the chat model.
export function meetingIntent(text: string) {
  const input = text.trim();
  if (/总结|查|提醒|记录|纪要|分析|翻译|确认|复盘一下|转述|取消|改期|改到|推迟|提前|不要|不用|别|暂缓|先不|如果|假如|是否|能否|有空吗|[吗么？?]|怎么|示例|例如|测试一下|查询|查一下|看一下|看看|只查|仅查|不要发|不发|不约|不安排|不想|无需|不要订|[“”"\x60\n]/.test(input)) return;
  const legacy = input.match(/^(?:约会(?:议)?|安排会议|book)\s+((?:今天|明天|后天|\d{4}-\d\d-\d\d)\s+\d\d?:\d\d.*)$/i);
  if (legacy) return legacy[1];
  if (!/(?:安排|约|预订|订个|订会议室|拉上|找个时间|开个会|找半小时|找\d+分钟|帮我开个|帮我和|帮我跟)/.test(input) ||
      !/(?:约|开会|开个|会议|同步|评审|讨论|聊|对齐|碰一下|安排|拉个会)/.test(input)) return;
  const mentions = input.match(/<@[UW][A-Z0-9]+>/g) || [];
  if (!mentions.length || /[<>@]/.test(input.replace(/<@[UW][A-Z0-9]+>/g,''))) return '';
  let rest = input.replace(/<@[UW][A-Z0-9]+>/g,' ').replace(/[\s，,、。！!]/g,'');
  const date = rest.match(/今天|明天|后天|\d{4}-\d\d-\d\d/g);
  if (date?.length !== 1) return '';
  rest = rest.replace(date[0],'');
  const durations = rest.match(/半(?:个)?小时|\d+分钟|(?:\d+|一|两|二)个?小时/g) || [];
  if (durations.length > 1) return '';
  const duration = durations[0] || '30分钟';
  rest = rest.replace(duration,'');
  const minutes = duration.startsWith('半') ? 30 : duration.endsWith('分钟') ? parseInt(duration) :
    60 * parseInt(duration.replace('一','1').replace(/[两二]/,'2'));
  const periods:Record<string,string> = {上午:'09:00-12:00',下午:'13:00-18:00',早上:'09:00-12:00',晚上:'18:00-21:00'};
  const period = rest.match(/上午|下午|早上|晚上/)?.[0] || '';
  rest = rest.replace(period,'');
  const clocks = rest.match(/(?:\d{1,2}|十[一二]?|[一二两三四五六七八九])(?:[:：]\d\d|点(?:半|\d{1,2}分)?)/g) || [];
  if (clocks.length > 2 || (!period && !clocks.length)) return '';
  if (clocks.length === 2 && !['-','到','至','~'].some(s=>rest.includes(clocks.join(s)))) return '';
  const times = clocks.map(clock=>{
    const [h,m] = clock.split(/[点:：]/);
    let hour = /^\d+$/.test(h) ? +h : h === '两' ? 2 : '零一二三四五六七八九十'.indexOf(h);
    if (h === '十一' || h === '十二') hour = h === '十一' ? 11 : 12;
    if ((period === '下午' || period === '晚上') && hour < 12) hour += 12;
    return hour + ':' + (m === '半' ? '30' : String(parseInt(m)||0).padStart(2,'0'));
  });
  rest = rest.replace(/(?:\d{1,2}|十[一二]?|[一二两三四五六七八九])(?:[:：]\d\d|点(?:半|\d{1,2}分)?)(?:[-到至~])?/g,'');
  if (/上午|下午|晚上|早上|周[一二三四五六日]|[点分时]|之前|之后|以后|以前|左右|或|美西|纽约|时区|每天|每周|重复|线上|远程|不|已|转发|建议|可能|[0-9]:/.test(rest)) return '';
  const title = rest.replace(/(?:帮我|麻烦你?|请你?|帮忙|给我|拉上|安排|预约|约上|约|找|预订|订|定)(?:一个|个)?(?:会议室|会议|会|时间)?/g,'')
    .replace(/^(?:我?和|我?跟|与|我|一起|开个会|开个|开会|聊一下|聊聊|聊下|讨论一下|讨论下|关于|的|时间|个|把|拉个会)+/,'')
    .replace(/(?:的会议|的会|开个会|吧|谢谢|一下会议室|会议室|顺便|并|再|也)+$/,'');
  return [date[0],times.join('-') || periods[period],minutes+'分钟',title || '工作同步',...mentions].join(' ');
}
