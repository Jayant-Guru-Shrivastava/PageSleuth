const DEFAULT_MODEL = 'gemini-3.1-pro-preview';
const DEFAULT_MAX_ITER = 8;

document.addEventListener('DOMContentLoaded', async () => {
  const viewMain = document.getElementById('view-main');
  const viewSettings = document.getElementById('view-settings');
  const btnToSettings = document.getElementById('btn-to-settings');
  const btnToMain = document.getElementById('btn-to-main');

  const queryEl = document.getElementById('query');
  const btnRun = document.getElementById('btn-run');
  const btnStop = document.getElementById('btn-stop');
  const statusEl = document.getElementById('status');

  const logWrap = document.getElementById('log-wrap');
  const logEl = document.getElementById('log');
  const finalEl = document.getElementById('final');
  const finalTextEl = document.getElementById('final-text');

  const footerMeta = document.getElementById('footer-meta');
  const btnCopyLogs = document.getElementById('btn-copy-logs');

  const apiKeyEl = document.getElementById('api-key');
  const modelEl = document.getElementById('model');
  const maxIterEl = document.getElementById('max-iter');
  const btnSave = document.getElementById('btn-save');
  const saveStatus = document.getElementById('save-status');

  // Running-run bookkeeping. Kept in popup so footer can show totals.
  let totalTokens = 0;
  let iterCount = 0;
  let lastRenderedIter = 0;
  let running = false;

  function show(view) {
    if (view === 'settings') {
      viewMain.classList.add('hidden');
      viewSettings.classList.remove('hidden');
      apiKeyEl.focus();
    } else {
      viewSettings.classList.add('hidden');
      viewMain.classList.remove('hidden');
    }
  }

  async function loadSettings() {
    const stored = await chrome.storage.local.get(['geminiApiKey', 'geminiModel', 'maxIterations']);
    apiKeyEl.value = stored.geminiApiKey || '';
    modelEl.value = stored.geminiModel || DEFAULT_MODEL;
    maxIterEl.value = stored.maxIterations || DEFAULT_MAX_ITER;
    return stored;
  }

  async function refreshMainState() {
    const { geminiApiKey } = await chrome.storage.local.get('geminiApiKey');
    if (!geminiApiKey) {
      btnRun.disabled = true;
      statusEl.classList.remove('ok', 'err');
      statusEl.innerHTML = 'No API key. <a id="setup-link">Add one →</a>';
      const link = document.getElementById('setup-link');
      if (link) link.addEventListener('click', () => show('settings'));
    } else if (!running) {
      btnRun.disabled = false;
      statusEl.classList.remove('err');
      statusEl.textContent = '';
    }
  }

  async function loadTabPreview() {
    const previewEl = document.getElementById('preview-title');
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) return;
      if (!tab.url || !/^https?:/.test(tab.url)) {
        previewEl.textContent = 'Not a regular web page';
        previewEl.classList.add('empty');
        return;
      }
      previewEl.textContent = tab.title || tab.url;
      previewEl.classList.remove('empty');
    } catch (_) {
      previewEl.textContent = '—';
      previewEl.classList.add('empty');
    }
  }

  // --- Navigation ---
  btnToSettings.addEventListener('click', async () => { await loadSettings(); show('settings'); });
  btnToMain.addEventListener('click', () => show('main'));

  // --- Save settings ---
  btnSave.addEventListener('click', async () => {
    const apiKey = apiKeyEl.value.trim();
    const model = modelEl.value.trim() || DEFAULT_MODEL;
    const mi = parseInt(maxIterEl.value, 10);
    const maxIterations = (isFinite(mi) && mi >= 2 && mi <= 20) ? mi : DEFAULT_MAX_ITER;
    await chrome.storage.local.set({ geminiApiKey: apiKey, geminiModel: model, maxIterations });
    saveStatus.classList.add('ok');
    saveStatus.textContent = 'Saved ✓';
    await refreshMainState();
    setTimeout(() => { saveStatus.textContent = ''; show('main'); }, 700);
  });

  // --- Run agent ---
  btnRun.addEventListener('click', async () => {
    const q = queryEl.value.trim();
    if (!q) { statusEl.classList.add('err'); statusEl.textContent = 'Enter a question first.'; return; }
    resetLog();
    setRunning(true);
    statusEl.classList.remove('err');
    statusEl.textContent = '';

    chrome.runtime.sendMessage({ type: 'RUN_AGENT', userQuery: q }, (resp) => {
      void chrome.runtime.lastError; // ignore transport noise
      if (resp && resp.ok === false) {
        if (resp.error === 'NO_API_KEY') {
          statusEl.classList.add('err');
          statusEl.innerHTML = 'No API key set. <a id="setup-link">Add one →</a>';
          const link = document.getElementById('setup-link');
          if (link) link.addEventListener('click', () => show('settings'));
        } else {
          statusEl.classList.add('err');
          statusEl.textContent = resp.error || 'Failed to start agent.';
        }
        setRunning(false);
      }
    });
  });

  btnStop.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'STOP_AGENT' }, () => { void chrome.runtime.lastError; });
    btnStop.disabled = true;
    btnStop.textContent = 'Stopping…';
  });

  btnCopyLogs.addEventListener('click', async () => {
    const { activeRun } = await chrome.storage.local.get('activeRun');
    const payload = activeRun ? JSON.stringify(activeRun, null, 2) : '(no run recorded yet)';
    try {
      await navigator.clipboard.writeText(payload);
      btnCopyLogs.textContent = 'Copied!';
      setTimeout(() => { btnCopyLogs.textContent = 'Copy logs'; }, 1200);
    } catch (_) {
      btnCopyLogs.textContent = 'Copy failed';
      setTimeout(() => { btnCopyLogs.textContent = 'Copy logs'; }, 1200);
    }
  });

  // --- Live step listener ---
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'AGENT_STEP') return;
    handleStep(msg.step);
  });

  // --- Rehydrate on popup open (if a run is in progress or just finished) ---
  chrome.runtime.sendMessage({ type: 'GET_RUN_STATE' }, (resp) => {
    void chrome.runtime.lastError;
    if (!resp || !resp.activeRun) return;
    const run = resp.activeRun;
    resetLog();
    queryEl.value = run.query || '';
    for (const step of run.steps) handleStep(step);
    if (run.status === 'running') setRunning(true);
    else if (run.status === 'done' || run.status === 'stopped' || run.status === 'max' || run.status === 'error') {
      setRunning(false);
    }
  });

  await refreshMainState();
  await loadTabPreview();

  // ============================================================
  // Helpers
  // ============================================================

  function setRunning(on) {
    running = on;
    btnRun.disabled = on;
    btnStop.disabled = !on;
    btnStop.textContent = 'Stop';
    btnCopyLogs.disabled = false;
    if (on) {
      logWrap.classList.add('active');
    }
  }

  function resetLog() {
    logEl.innerHTML = '';
    finalEl.classList.remove('active');
    finalTextEl.textContent = '';
    logWrap.classList.remove('active');
    totalTokens = 0;
    iterCount = 0;
    lastRenderedIter = 0;
    updateFooter();
  }

  function updateFooter() {
    const parts = [];
    if (iterCount > 0) parts.push(iterCount + ' iter');
    if (totalTokens > 0) parts.push(totalTokens.toLocaleString() + ' tokens');
    if (parts.length === 0) {
      footerMeta.innerHTML = 'Powered by <strong>Google Gemini</strong>';
    } else {
      footerMeta.textContent = parts.join(' · ');
    }
  }

  function ensureIterHeader(iter) {
    if (!iter) return;
    if (iter === lastRenderedIter) return;
    lastRenderedIter = iter;
    const h = document.createElement('div');
    h.className = 'iter-header';
    h.textContent = 'Iteration ' + iter;
    logEl.appendChild(h);
  }

  function addCard({ type, label, body, bodyRaw, errorFlag }) {
    const card = document.createElement('div');
    card.className = 'card card-' + type + (errorFlag ? ' error' : '');
    const l = document.createElement('div');
    l.className = 'card-label';
    l.textContent = label;
    card.appendChild(l);

    if (bodyRaw) {
      const pre = document.createElement('pre');
      pre.textContent = bodyRaw;
      pre.classList.add('collapsible-body');
      const toggle = document.createElement('span');
      toggle.className = 'card-toggle';
      toggle.textContent = '[expand]';
      toggle.addEventListener('click', () => {
        const open = pre.classList.toggle('expanded');
        toggle.textContent = open ? '[collapse]' : '[expand]';
      });
      if (body) {
        const b = document.createElement('div');
        b.className = 'card-body';
        b.appendChild(document.createTextNode(body + ' '));
        b.appendChild(toggle);
        card.appendChild(b);
      } else {
        const b = document.createElement('div');
        b.className = 'card-body';
        b.appendChild(toggle);
        card.appendChild(b);
      }
      card.appendChild(pre);
    } else if (body) {
      const b = document.createElement('div');
      b.className = 'card-body';
      b.textContent = body;
      card.appendChild(b);
    }

    logEl.appendChild(card);
    scrollToBottom();
  }

  function scrollToBottom() {
    logWrap.scrollTop = logWrap.scrollHeight;
  }

  function handleStep(step) {
    logWrap.classList.add('active');

    switch (step.type) {
      case 'llm-call':
        iterCount = Math.max(iterCount, step.iteration || 0);
        updateFooter();
        ensureIterHeader(step.iteration);
        addCard({ type: 'meta', label: '↺ Calling LLM (iter ' + step.iteration + ')', body: '' });
        break;

      case 'llm-usage': {
        const u = step.usage || {};
        let t = 0;
        if (typeof u.totalTokenCount === 'number') t = u.totalTokenCount;
        else if (typeof u.promptTokenCount === 'number' && typeof u.candidatesTokenCount === 'number') {
          t = u.promptTokenCount + u.candidatesTokenCount;
        }
        totalTokens += t;
        updateFooter();
        break;
      }

      case 'thought':
        ensureIterHeader(step.iteration);
        addCard({ type: 'thought', label: '💭 Thought', body: step.text });
        break;

      case 'tool-call': {
        ensureIterHeader(step.iteration);
        const argStr = JSON.stringify(step.args || {});
        addCard({
          type: 'tool-call',
          label: '🔧 Tool call',
          body: step.name + '(' + truncate(argStr, 180) + ')'
        });
        break;
      }

      case 'tool-result': {
        ensureIterHeader(step.iteration);
        const isErr = step.result && step.result.error;
        const bodyRaw = JSON.stringify(step.result, null, 2);
        const summary = summarizeResult(step.name, step.result);
        addCard({
          type: 'tool-result',
          label: isErr ? '✗ Tool error' : '✓ Tool result',
          body: summary,
          bodyRaw,
          errorFlag: !!isErr
        });
        break;
      }

      case 'parse-error':
        ensureIterHeader(step.iteration);
        addCard({
          type: 'error',
          label: '⚠ Parse error',
          body: step.message || 'LLM response did not parse; asking for a retry.',
          bodyRaw: step.text || ''
        });
        break;

      case 'final-answer':
        finalTextEl.textContent = step.text;
        finalEl.classList.add('active');
        setRunning(false);
        scrollToBottom();
        break;

      case 'max-iterations':
        addCard({
          type: 'meta',
          label: '⏱ Max iterations reached',
          body: 'Agent stopped after ' + step.limit + ' turns without producing a final answer.'
        });
        setRunning(false);
        break;

      case 'stopped':
        addCard({ type: 'meta', label: '■ Stopped', body: 'Run cancelled by user.' });
        setRunning(false);
        break;

      case 'error':
        addCard({ type: 'error', label: '⚠ Error', body: step.message || 'Unknown error.' });
        setRunning(false);
        break;

      default:
        break;
    }
  }

  function truncate(s, n) {
    if (typeof s !== 'string') return '';
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function summarizeResult(name, result) {
    if (!result) return '(empty)';
    if (result.error) return result.error;
    if (name === 'extract_current_page') {
      return 'title: "' + truncate(result.title || '', 60) + '" · ' +
        (result.wordCount || 0) + ' words · ' +
        (result.text ? result.text.length : 0) + ' chars of text';
    }
    if (name === 'search_in_page') {
      const m = result.matches || [];
      return m.length + ' match' + (m.length === 1 ? '' : 'es') +
        (m.length ? ' · first: "' + truncate(m[0].snippet || '', 100) + '"' : '');
    }
    if (name === 'calculate') {
      return 'result = ' + result.result;
    }
    return truncate(JSON.stringify(result), 200);
  }
});
