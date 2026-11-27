// Keyword rules, due dates and the todo record, shared by both routes so they produce the same todos.json:
//   listener/  (full OpenQQ over OneBot)  and  src/  (the slim collector).
// The space imports this format (see docs/SPACE.md); keep the field names stable.

// A message that names one of these is a notice worth a todo. Adjust to your groups.
export const NOTICE_RE = /(作业|实验报告|截止|提交|上交|创建工程|考试|团费|报名|登记|问卷|第二课堂|签字材料|活动|讲座|竞赛|学分)/;
// Advertising: dropped even when it also names a notice word.
export const AD_RE = /(利润|到账|多撸|微信机器人|扩列|交友|RAMPART)/;
export const isNotice = text => NOTICE_RE.test(text) && !AD_RE.test(text);

const DEFAULT_TZ = 'Asia/Shanghai';
const pad = n => String(n).padStart(2, '0');
const fmt = ({ y, m, d }) => `${y}-${pad(m)}-${pad(d)}`;
// Calendar date of an instant in a time zone; never the machine's own zone or UTC.
function dateIn(ms, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  return { y: +p.year, m: +p.month, d: +p.day };
}
const shift = ({ y, m, d }, days) => {
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
};

// Due date of a notice, relative to when the message was sent (not when this code runs).
// Returns { due: 'YYYY-MM-DD' (optionally with ' 24:00' or ' 晚') | null, label: the words it came from | null }.
export function extractDue(text, sentAtMs, timeZone = DEFAULT_TZ) {
  const today = dateIn(sentAtMs, timeZone);
  if (/今晚\s*12\s*点|今晚\s*24\s*点|截止今晚/.test(text)) return { due: fmt(today) + ' 24:00', label: '今晚12点前' };
  if (/今晚/.test(text)) return { due: fmt(today) + ' 晚', label: '今晚' };
  if (/明天/.test(text)) return { due: fmt(shift(today, 1)), label: '明天' };
  if (/下下周/.test(text)) return { due: fmt(shift(today, 14)), label: '下下周' };
  if (/下周/.test(text)) return { due: fmt(shift(today, 7)), label: '下周' };
  if (/本周/.test(text)) return { due: fmt(today), label: '本周' };
  const m = text.match(/(\d{1,2})月(\d{1,2})[日号]/);
  if (m) {
    const month = +m[1], day = +m[2];
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      // The year that puts the date closest to the message: a December notice about "1月5日" means next January.
      const sent = Date.UTC(today.y, today.m - 1, today.d);
      const distance = y => Math.abs(Date.UTC(y, month - 1, day) - sent);
      const year = [today.y - 1, today.y + 1].reduce((best, y) => (distance(y) < distance(best) ? y : best), today.y);
      return { due: `${year}-${pad(month)}-${pad(day)}`, label: `${m[1]}月${m[2]}日` };
    }
  }
  return { due: null, label: null };
}

// One todo as written to todos.json by either route.
export function todoFrom({ messageId, text, groupId, groupName, sender, sentAtMs, timeZone = DEFAULT_TZ }) {
  const { due, label } = extractDue(text, sentAtMs, timeZone);
  return {
    message_id: messageId,
    title: text.replace(/\s+/g, ' ').slice(0, 100),
    group_id: groupId,
    group_name: groupName,
    sender,
    due,
    due_label: label,
    created_at: new Date(sentAtMs).toISOString(),
  };
}
