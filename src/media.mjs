// Announcement pictures: QQ gives only their ids; the pictures themselves are public images on gdynamic.qpic.cn.
// Downloaded here, in the host process, with a time and size limit. No QQ ticket or cookie is sent.
const TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp' };

// The original size first, then the size QQ's own announcement page shows.
export const noticePictureUrls = id => ['0', '628'].map(size => `https://gdynamic.qpic.cn/gdynamic/${encodeURIComponent(id)}/${size}`);

export async function downloadPicture(urls, { timeoutMs = 20000, maxBytes = 20 * 1024 * 1024, fetchImpl = fetch } = {}) {
  let lastError = new Error('没有地址');
  for (const url of urls) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      if (!type.startsWith('image/')) throw new Error(`返回的不是图片（${type || '没有类型'}）`);
      if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('图片太大');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > maxBytes) throw new Error(bytes.length ? '图片太大' : '图片是空的');
      return { bytes, ext: TYPES[type] ?? '.jpg' };
    } catch (error) { lastError = error; }
  }
  throw lastError;
}
