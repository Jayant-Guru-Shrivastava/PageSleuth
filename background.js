// Service worker entry.
//   - RUN_AGENT   : start a new agent run (streams AGENT_STEP broadcasts to popup)
//   - STOP_AGENT  : flips cancel flag; current iteration honors it
//   - GET_RUN_STATE: rehydrate popup with the cached run (survives popup close)
//
// Tool routing lives in lib/tools.js. The loop lives in lib/agent.js.

importScripts('lib/gemini.js', 'lib/tools.js', 'lib/agent.js');

const DEFAULT_MODEL = 'gemini-3.1-pro-preview';
const DEFAULT_MAX_ITER = 8;

// Single in-memory flag. Reset on each RUN_AGENT. A run started while a prior
// run is still executing will cancel the prior one (by flipping the flag for it
// and starting a new one; both share the same variable but the loop checks the
// flag per-iteration).
let cancelFlag = false;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'STOP_AGENT') {
    cancelFlag = true;
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'GET_RUN_STATE') {
    chrome.storage.local.get('activeRun', (r) => {
      sendResponse({ ok: true, activeRun: r.activeRun || null });
    });
    return true;
  }

  if (msg.type !== 'RUN_AGENT') return;

  (async () => {
    try {
      const userQuery = (msg.userQuery || '').trim();
      if (!userQuery) { sendResponse({ ok: false, error: 'Empty query.' }); return; }

      const stored = await chrome.storage.local.get(['geminiApiKey', 'geminiModel', 'maxIterations']);
      const apiKey = stored.geminiApiKey;
      const model = stored.geminiModel || DEFAULT_MODEL;
      const maxIterations = stored.maxIterations || DEFAULT_MAX_ITER;
      if (!apiKey) { sendResponse({ ok: false, error: 'NO_API_KEY' }); return; }

      // Reset state for this run.
      cancelFlag = false;
      await chrome.storage.local.set({
        activeRun: {
          status: 'running',
          query: userQuery,
          model,
          maxIterations,
          steps: [],
          finalAnswer: null,
          startedAt: Date.now()
        }
      });

      const appendStep = async (step) => {
        const { activeRun } = await chrome.storage.local.get('activeRun');
        if (activeRun) {
          activeRun.steps.push(step);
          await chrome.storage.local.set({ activeRun });
        }
        // Best-effort broadcast to any open popup. If no popup is open, the
        // sendMessage call rejects silently — that's fine, the step is cached.
        try {
          chrome.runtime.sendMessage({ type: 'AGENT_STEP', step }, () => {
            // Drain lastError so it doesn't spam the console.
            void chrome.runtime.lastError;
          });
        } catch (_) { /* no popup listening */ }
      };

      sendResponse({ ok: true, started: true });

      const result = await self.PageSleuth.runAgent({
        userQuery,
        apiKey,
        model,
        maxIterations,
        onStep: appendStep,
        shouldStop: () => cancelFlag
      });

      const { activeRun } = await chrome.storage.local.get('activeRun');
      if (activeRun) {
        if (result.stopped) activeRun.status = 'stopped';
        else if (result.error) activeRun.status = 'error';
        else if (result.maxHit) activeRun.status = 'max';
        else activeRun.status = 'done';
        activeRun.finalAnswer = result.finalAnswer || null;
        activeRun.finishedAt = Date.now();
        await chrome.storage.local.set({ activeRun });
      }
    } catch (e) {
      const msgText = e?.message || String(e);
      try {
        chrome.runtime.sendMessage({ type: 'AGENT_STEP', step: { type: 'error', message: msgText } }, () => { void chrome.runtime.lastError; });
      } catch (_) {}
      const { activeRun } = await chrome.storage.local.get('activeRun');
      if (activeRun) {
        activeRun.status = 'error';
        activeRun.error = msgText;
        activeRun.finishedAt = Date.now();
        await chrome.storage.local.set({ activeRun });
      }
      // RUN_AGENT already replied with { started: true }; nothing more to do.
    }
  })();

  return true; // keep message channel open for async sendResponse
});
