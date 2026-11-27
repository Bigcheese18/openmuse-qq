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

// 关键词、截止时间和待办格式放在 src/todo-rules.mjs，A 路（这里）和 B 路（src/ 精简版）共用，
// 两边写出的 todos.json 完全一致。截止时间按北京时间算，跨年的「1月5日」会算到下一年。
export { extractDue, NOTICE_RE, AD_RE, isNotice, todoFrom } from "../../src/todo-rules.mjs";
