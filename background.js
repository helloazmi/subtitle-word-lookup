// Fetches dictionary pages for the content script (avoids page CSP/CORS issues).
// Only the two dictionary hosts are allowed.

const ALLOWED_HOSTS = new Set([
  'folkets-lexikon.csc.kth.se',
  'en.wiktionary.org',
]);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'fetch') return;

  let url;
  try {
    url = new URL(msg.url);
  } catch {
    sendResponse({ ok: false, error: 'bad url' });
    return;
  }
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname)) {
    sendResponse({ ok: false, error: 'host not allowed' });
    return;
  }

  fetch(url.href, {
    headers: { 'Api-User-Agent': 'SubtitleWordLookup/0.1 (Chrome extension)' },
  })
    .then(async (r) => {
      if (r.status === 404) return sendResponse({ ok: true, text: '' });
      if (!r.ok) return sendResponse({ ok: false, error: `HTTP ${r.status}` });
      sendResponse({ ok: true, text: await r.text() });
    })
    .catch((e) => sendResponse({ ok: false, error: String(e) }));

  return true; // async response
});
