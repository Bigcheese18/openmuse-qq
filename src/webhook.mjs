// Optional push of new todos to another system (for example Muse). The local todos.json is written first,
// so a webhook that is down only costs the push, never the todo.
import { createHmac } from 'node:crypto';

export function createWebhook({ url, token = '', secret = '', attempts = 3, retryDelayMs = 2000, timeoutMs = 10000 }) {
  if (!url) return null;
  return async function send(todos) {
    const body = JSON.stringify({ type: 'todos.created', source: 'openmuse-qq', sentAt: new Date().toISOString(), todos });
    const headers = { 'Content-Type': 'application/json', 'User-Agent': 'openmuse-qq' };
    if (token) headers.Authorization = `Bearer ${token}`;
    // Same scheme as OneBot HTTP POST: HMAC-SHA256 of the raw body.
    if (secret) headers['X-Signature'] = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        await response.body?.cancel();
        if (response.ok) return;
        lastError = new Error(`HTTP ${response.status}`);
        // A 4xx other than 408/429 will not get better by retrying.
        if (response.status < 500 && ![408, 429].includes(response.status)) break;
      } catch (error) { lastError = error; }
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, retryDelayMs * 4 ** (attempt - 1)));
    }
    throw new Error(`Webhook 推送失败：${lastError?.message ?? lastError}`);
  };
}
