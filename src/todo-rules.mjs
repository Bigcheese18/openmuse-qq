// Keyword rules, due dates and the record written to data/todos.json (by `start` and `replay`).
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

// Words that name a different day than 今天; a 今天 deadline stops at the first of these.
// Month-day patterns tolerate spaces ("12 月 2 日" as well as "12月2日"), because group messages often write them spaced.
const MD_RE = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/;
const DATE_WORD_RE = /今晚|明天|后天|下下周|下周|本周|下个月|\d{1,2}\s*月\s*\d{1,2}\s*[日号]/;
const toMin = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
// Weekday of a calendar date, Monday=1 .. Sunday=7.
const weekdayOf = ({ y, m, d }) => ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
const WEEKDAY = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 7, '天': 7 };

// Clock times in a slice of text, converted to 24-hour HH:MM.
// A time inherits the nearest period （上午/下午/晚上/中午/凌晨/早上） mentioned before it;
// 下午/晚上/中午 add 12 when the hour is under 12, 上午/凌晨/早上 stay.
// 晚上12点 is midnight, written 24:00 (the import maps it to 23:59, like 今晚12点）.
function extractTimes(slice) {
  const markers = [];
  const markerRe = /(今天)?\s*(上午|下午|晚上|中午|凌晨|早上)/g;
  let mm;
  while ((mm = markerRe.exec(slice))) markers.push({ index: mm.index, period: mm[2] });
  const out = [];
  const convert = (index, hour, minute) => {
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return;
    let period = null;
    for (const mk of markers) {
      if (mk.index < index) period = mk.period;
      else break;
    }
    let h = hour;
    if (period && (period === '下午' || period === '晚上' || period === '中午') && h < 12) h += 12;
    if (period === '晚上' && h === 12) h = 24;
    out.push(`${pad(h)}:${pad(minute)}`);
  };
  const colonRe = /(\d{1,2})\s*[:：]\s*(\d{1,2})/g;
  let cm;
  while ((cm = colonRe.exec(slice))) convert(cm.index, +cm[1], +cm[2]);
  const dianRe = /(\d{1,2})\s*点(?:\s*(\d{1,2})\s*分|半)?/g;
  let dm;
  while ((dm = dianRe.exec(slice))) {
    const minute = dm[2] !== undefined ? +dm[2] : (dm[0].includes('半') ? 30 : 0);
    convert(dm.index, +dm[1], minute);
  }
  return out;
}

// A month-day in text, with spaces tolerated ("12 月 2 日" as well as "12月2日").
// Returns { due: 'YYYY-MM-DD', label } or null. Year is the one closest to the message date.
function monthDay(text, today) {
  const m = text.match(MD_RE);
  if (!m) return null;
  const month = +m[1], day = +m[2];
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const sent = Date.UTC(today.y, today.m - 1, today.d);
  const distance = y => Math.abs(Date.UTC(y, month - 1, day) - sent);
  const year = [today.y - 1, today.y + 1].reduce((best, y) => (distance(y) < distance(best) ? y : best), today.y);
  return { due: `${year}-${pad(month)}-${pad(day)}`, label: `${m[1]}月${m[2]}日` };
}

// Due date of a notice, relative to when the message was sent (not when this code runs).
// Returns { due: 'YYYY-MM-DD' (optionally with ' HH:MM', ' 24:00' or ' 晚') | null, label: the words it came from | null }.
export function extractDue(text, sentAtMs, timeZone = DEFAULT_TZ) {
  const today = dateIn(sentAtMs, timeZone);
  if (/今晚\s*12\s*点|今晚\s*24\s*点|截止今晚/.test(text)) return { due: fmt(today) + ' 24:00', label: '今晚12点前' };
  const todayIdx = text.indexOf('今天');
  if (todayIdx >= 0) {
    // Only the 今天 part counts, up to the next date word, so a 明天 time is not read as 今天.
    const rest = text.slice(todayIdx);
    const next = rest.slice(2).search(DATE_WORD_RE);
    const segment = next >= 0 ? rest.slice(0, 2 + next) : rest;
    const times = extractTimes(segment);
    if (times.length) {
      const earliest = times.reduce((a, b) => (toMin(a) <= toMin(b) ? a : b));
      return { due: fmt(today) + ' ' + earliest, label: '今天 ' + earliest };
    }
    // 今天 with no clock time counts only when no other date word is named.
    if (!DATE_WORD_RE.test(text)) return { due: fmt(today), label: '今天' };
  }
  if (/今晚/.test(text)) return { due: fmt(today) + ' 晚', label: '今晚' };
  if (/明天/.test(text)) return { due: fmt(shift(today, 1)), label: '明天' };
  // A named weekday beats a bare "下周"/"本周": "下周三" is the Wednesday of next week, not today+7.
  // Monday of this week, then step to the named day.
  const mondayThisWeek = shift(today, -(weekdayOf(today) - 1));
  const weekdayMatch = text.match(/(下下周|下周|本周)\s*([一二三四五六日天])/);
  if (weekdayMatch) {
    const base = weekdayMatch[1] === '下下周' ? shift(mondayThisWeek, 14) : weekdayMatch[1] === '下周' ? shift(mondayThisWeek, 7) : mondayThisWeek;
    const day = shift(base, WEEKDAY[weekdayMatch[2]] - 1);
    return { due: fmt(day), label: weekdayMatch[1] + weekdayMatch[2] };
  }
  if (/下下周/.test(text)) return { due: fmt(shift(today, 14)), label: '下下周' };
  if (/下周/.test(text)) return { due: fmt(shift(today, 7)), label: '下周' };
  if (/本周/.test(text)) return { due: fmt(today), label: '本周' };
  // An activity notice names several dates (sign-up window, then the event itself):
  // the date after "活动时间" is the event, which is what the todo is about.
  const activityIdx = text.indexOf('活动时间');
  if (activityIdx >= 0) {
    const found = monthDay(text.slice(activityIdx), today);
    if (found) return found;
  }
  return monthDay(text, today) ?? { due: null, label: null };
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
