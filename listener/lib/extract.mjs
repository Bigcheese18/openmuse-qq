// 从 OneBot 群消息里抽文本、抽截止时间的公共逻辑。
// listener.mjs 和 replay.mjs 共用，保持两边行为一致。
export function textOf(msg) {
  if (typeof msg.message === "string") return msg.message;
  if (Array.isArray(msg.message)) {
    return msg.message.map(s => {
      if (s.type === "text") return s.data.text;
      if (s.type === "image") return `[图片${s.data.summary || ""}]`;
      if (s.type === "at") return s.data.qq === "all" ? "@全体成员" : `@${s.data.qq}`;
      // 回复类消息：正文藏在 replyElement 的 sourceMsgTextElems 里
      if (s.type === "openqq_element" && s.data.element?.replyElement) {
        const elems = s.data.element.replyElement.sourceMsgTextElems || [];
        return elems.map(e => e.textElemContent || "").join("");
      }
      return "";
    }).join("");
  }
  return msg.raw_message || "";
}

// 截止时间抽取：返回 { due, label }，due 为 ISO 日期或 null。
// 注意：中文相对时间（今晚/明天/下周）是按消息发送时间算的，不是按运行时间。
export function extractDue(text, now) {
  const d = new Date(now);
  const fmt = (dt) => dt.toISOString().slice(0, 10);
  if (/今晚\s*12\s*点|今晚\s*24\s*点|截止今晚/.test(text)) {
    const dt = new Date(d); dt.setHours(24, 0, 0, 0);
    return { due: fmt(dt) + " 24:00", label: "今晚12点前" };
  }
  if (/今晚/.test(text)) return { due: fmt(d) + " 晚", label: "今晚" };
  if (/明天/.test(text)) { const dt = new Date(d); dt.setDate(dt.getDate() + 1); return { due: fmt(dt), label: "明天" }; }
  if (/下下周/.test(text)) { const dt = new Date(d); dt.setDate(dt.getDate() + 14); return { due: fmt(dt), label: "下下周" }; }
  if (/下周/.test(text)) { const dt = new Date(d); dt.setDate(dt.getDate() + 7); return { due: fmt(dt), label: "下周" }; }
  if (/本周/.test(text)) return { due: fmt(d), label: "本周" };
  const m = text.match(/(\d{1,2})月(\d{1,2})[日号]/);
  if (m) return { due: `${d.getFullYear()}-${String(m[1]).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}`, label: `${m[1]}月${m[2]}日` };
  return { due: null, label: null };
}

// 通知关键词：命中才抽成待办。按自己的群改。
export const NOTICE_RE = /(作业|实验报告|截止|提交|上交|创建工程|考试|团费|报名|登记|问卷|第二课堂|签字材料|活动|讲座|竞赛|学分)/;
// 广告关键词：命中直接丢掉。
export const AD_RE = /(利润|到账|多撸|微信机器人|扩列|交友|RAMPART)/;
