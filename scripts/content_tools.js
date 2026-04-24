// PageSleuth content-script tool runner. Lives in the active tab.
//
// Handles:
//   PING           → { ok: true } (used by the service worker to probe injection)
//   TOOL_CALL      → { ok, data } for name ∈ { extract_current_page, search_in_page }
//
// Uses window.InkView.extract from lib/extractor.js (injected just before this file).

(function () {
  if (window.__pageSleuthToolsInstalled) return;
  window.__pageSleuthToolsInstalled = true;

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'PING') { sendResponse({ ok: true }); return; }
    if (msg.type !== 'TOOL_CALL') return;

    try {
      if (msg.name === 'extract_current_page') {
        sendResponse({ ok: true, data: extractCurrentPage() });
        return;
      }
      if (msg.name === 'search_in_page') {
        const q = String((msg.args && msg.args.query) || '').trim();
        const max = Math.max(1, Math.min(Number((msg.args && msg.args.max_results) || 5), 20));
        sendResponse({ ok: true, data: searchInPage(q, max) });
        return;
      }
      sendResponse({ ok: false, error: "Unknown content-side tool: '" + msg.name + "'" });
    } catch (e) {
      sendResponse({ ok: false, error: e?.message || String(e) });
    }
  });

  function extractCurrentPage() {
    if (!window.InkView || typeof window.InkView.extract !== 'function') {
      throw new Error('Extractor not available on this page.');
    }
    const p = window.InkView.extract(document);
    const tmp = document.createElement('div');
    tmp.innerHTML = p.content || '';
    const text = (tmp.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40000);
    return {
      title: p.title || document.title || '',
      url: location.href,
      siteName: p.siteName || '',
      wordCount: p.wordCount || 0,
      readTime: p.readTime || 0,
      text
    };
  }

  function searchInPage(query, maxResults) {
    if (!query) return { matches: [] };
    const needle = query.toLowerCase();

    const raw = document.body ? document.body.innerText : '';
    // Split on sentence boundaries. Keep it simple; the LLM just needs context.
    const sentences = raw.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
    const matches = [];
    for (const sRaw of sentences) {
      if (matches.length >= maxResults) break;
      const s = sRaw.trim();
      if (!s) continue;
      if (s.toLowerCase().indexOf(needle) === -1) continue;
      matches.push({
        snippet: s.length > 300 ? s.slice(0, 300) + '…' : s,
        selector_hint: guessBlockTag(s)
      });
    }
    return { matches, query, total: matches.length };
  }

  function guessBlockTag(snippet) {
    // Cheap heuristic: walk paragraphs and headings, find the first one whose
    // text contains a prefix of the snippet. Good enough for the LLM's context.
    const probe = snippet.slice(0, 60).toLowerCase();
    const nodes = document.querySelectorAll('p, h1, h2, h3, h4, li, blockquote');
    for (const n of nodes) {
      const t = (n.innerText || '').toLowerCase();
      if (t.indexOf(probe) !== -1) return n.tagName;
    }
    return 'P';
  }
})();
