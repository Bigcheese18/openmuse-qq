// Keyword rules. Two jobs:
//  1. prefilter: decide whether a batch of messages is worth sending to Claude at all (cheap, deliberately broad);
//  2. fallback: when Claude is unavailable, turn obvious messages into todos so nothing is lost (narrow).

const BROAD = new RegExp([
  '待办', 'todo', 'to-do', '记得', '别忘', '忘了', '提醒', '截止', 'ddl', 'deadline', '务必', '尽快', '抓紧',
  '之前', '以前', '前[把将交提发完]', '提交', '上交', '交[一个份]', '发[我给到]', '填[写一表好]', '报名', '签到', '接龙',
  '确认', '安排', '负责', '跟进', '处理', '完成', '准备', '整理', '开会', '会议', '评审', '汇报', '[周日月]报',
  '今天', '今晚', '明[天早晚]', '后天', '下周', '本周', '这周', '月底', '周[一二三四五六日天末]', '星期', '礼拜',
  '\\d{1,2}[:：]\\d{2}', '\\d{1,2}[点时]', '\\d{1,2}[月号日]', '麻烦', '请(?:大家|各位|你|您)', '帮[忙我]', '需要', '要求', '通知',
].join('|'), 'i');

const STRONG = /待办|todo|记得|别忘|提醒|截止|ddl|deadline|务必/i;
const TIME = /今天|今晚|明[天早晚]|后天|下周|本周|这周|月底|周[一二三四五六日天末]|星期|礼拜|\d{1,2}[:：]\d{2}|\d{1,2}[点时]|\d{1,2}[月号日]|之前|以前/;

export function isCandidate(message, extraKeywords = []) {
  if (message.at_me || message.at_all) return true;
  if (BROAD.test(message.text)) return true;
  return extraKeywords.some(word => message.text.toLowerCase().includes(word.toLowerCase()));
}

export function ruleTodos(messages) {
  const todos = [];
  for (const [index, message] of messages.entries()) {
    const strong = STRONG.test(message.text) || ((message.at_all || message.at_me) && TIME.test(message.text));
    if (!strong) continue;
    const title = message.text.replace(/\s+/g, ' ').replace(/^(?:@\S+\s*)+/, '').trim().slice(0, 120);
    if (!title) continue;
    todos.push({ title, assignee: message.at_all ? '全体' : message.at_me ? '我' : '', due: '',
      due_text: message.text.match(TIME)?.[0] ?? '', for_me: Boolean(message.at_me || message.at_all), source: [index + 1] });
  }
  return todos;
}
