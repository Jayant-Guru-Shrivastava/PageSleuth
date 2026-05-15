# PageSleuth — Page Research Agent

Assignment 3 for EAG V3. A Chrome extension that embeds an **LLM-in-a-loop AI agent**. You ask a question about the current web page; Gemini iteratively calls tools, reads the results, and decides the next step until it has an answer. The popup shows the full reasoning chain live — every thought, every tool call, every tool result.

**▶ Demo video:** [youtu.be/vpHwaaZhePc](https://youtu.be/vpHwaaZhePc)

## What makes it an agent

The extension wires a **tool-calling loop** around Google Gemini:

```
user query
   │
   ▼
[SYSTEM prompt + full history] ─► Gemini ─► JSON { thought, tool | final_answer }
                                               │
                                ┌──────────────┴──────────────┐
                                ▼                             ▼
                          tool_call                       final_answer
                                │                             │
                                ▼                             ▼
                          dispatchTool()                    DONE
                                │
                    result appended to history
                                │
                                └─► loop (up to 8 turns)
```

Every Gemini call carries the entire history — satisfying the "each query stores ALL past interaction" requirement literally.

## The three tools

| Name | Where it runs | Purpose |
|---|---|---|
| `extract_current_page()` | content script | Clean article text + title + word count of the active tab (via `lib/extractor.js`, reused from Assignment-2). |
| `search_in_page(query, max_results=5)` | content script | Case-insensitive sentence-level search across the page. |
| `calculate(expression)` | service worker | Safe arithmetic (shunting-yard evaluator — no `eval`/`Function`). `+ - * / %` and parentheses. |

## Install

1. Open `chrome://extensions`.
2. Toggle **Developer mode** on.
3. Click **Load unpacked** and pick this folder (`Assignment-3/pagesleuth`).
4. Click the PageSleuth icon in the toolbar → gear icon → paste a Gemini API key ([get one here](https://aistudio.google.com/app/apikey)) → **Save**.

## Try it

Open a normal `https://` article (NYT, Wikipedia, a Paul Graham essay, anything) and try:

1. **"What's 20% of the largest dollar amount on this page?"** — chains `extract_current_page` → `calculate`.
2. **"How many times does the author mention <keyword>? Quote three different sentences."** — uses `search_in_page`.
3. **"What's the total word count divided by 230 reading speed?"** — chains `extract_current_page` → `calculate`.

Leave the popup open while the agent runs — you'll see iteration headers with thought / tool-call / tool-result cards, then a green final-answer card at the end.

## Capturing logs for the submission

- **In-popup:** click **Copy logs** in the footer. This copies a structured JSON payload of every step (prompts + results + final answer) straight to your clipboard.
- **Full prompts:** open `chrome://extensions` → PageSleuth → **service worker** to open the SW DevTools. Every iteration is a `console.group('PageSleuth iter N')` with the exact prompt sent to Gemini and the raw response received.

## File map

```
pagesleuth/
├── manifest.json              Manifest V3, permissions, SW + popup
├── background.js              Service worker: routes RUN_AGENT / STOP_AGENT / GET_RUN_STATE
├── popup.html                 Main + Settings views, inline CSS
├── scripts/
│   ├── popup.js               UI controller, card renderer, listens for AGENT_STEP broadcasts
│   └── content_tools.js       Runs in the page: extract_current_page, search_in_page
├── lib/
│   ├── gemini.js              callGemini() — fetch wrapper for Gemini generateContent
│   ├── tools.js               Tool registry + dispatcher + safe calculate (shunting-yard)
│   ├── agent.js               SYSTEM_PROMPT + runAgent loop + parseAgentResponse
│   └── extractor.js           Reader-mode content extractor (copied from Assignment-2)
└── icons/                     16 / 48 / 128 px
```

## Design notes

- **Agent loop is in the service worker.** The popup can close mid-run and the agent keeps going. Steps are cached to `chrome.storage.local.activeRun` so a reopened popup rehydrates the full log.
- **Output format is plain JSON via prompt**, not Gemini's native function-calling API. That's deliberate: the course wants *you* to implement the loop.
- **Fenced JSON** (` ```json … ``` `) from Gemini is stripped in `parseAgentResponse` before `JSON.parse`. This is the single most common failure mode of JSON-only agents.
- **`calculate` never uses `eval`/`Function`.** MV3 CSP blocks them in the service worker anyway — the shunting-yard evaluator in `lib/tools.js` is the safe path.

## Note for demo
This README was extended by SlideAgent's PR-Drafter sibling — a small showcase of MCP-driven git workflows.
