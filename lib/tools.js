// Tool registry + dispatcher. Runs inside the service worker.
//
// Three tools:
//   - calculate           (worker-side, safe shunting-yard evaluator)
//   - extract_current_page (content-script side)
//   - search_in_page       (content-script side)
//
// Content-side tools are dispatched via chrome.tabs.sendMessage after a
// PING-then-inject guard (pattern from Hush scripts/popup.js:108-123).

const TOOL_DESCRIPTORS = [
  {
    name: 'extract_current_page',
    where: 'content',
    description: 'Returns { title, url, siteName, wordCount, text } for the current tab. `text` is up to 40 000 chars of cleaned article body.'
  },
  {
    name: 'search_in_page',
    where: 'content',
    description: 'Returns { matches: [{ snippet, selector_hint }] } for sentences in the current tab that contain `query` (case-insensitive).'
  },
  {
    name: 'calculate',
    where: 'worker',
    description: 'Evaluates a safe arithmetic expression. Supports + - * / % ( ) and decimals. Returns { result }.'
  }
];

async function ensureContentInjected(tabId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    if (r && r.ok) return;
  } catch (_) { /* not injected yet */ }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['lib/extractor.js', 'scripts/content_tools.js']
  });
}

async function dispatchTool(name, args) {
  const desc = TOOL_DESCRIPTORS.find(t => t.name === name);
  if (!desc) {
    return { error: `Unknown tool '${name}'. Available: ${TOOL_DESCRIPTORS.map(t => t.name).join(', ')}.` };
  }

  if (desc.where === 'worker') {
    if (name === 'calculate') return safeCalculate(args && args.expression);
    return { error: `Tool '${name}' has no worker-side implementation.` };
  }

  // content-script tool
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return { error: 'No active tab.' };
  if (!tab.url || !/^https?:/.test(tab.url)) {
    return { error: 'Current tab is not a regular https page. Open a normal web page and try again.' };
  }
  try {
    await ensureContentInjected(tab.id);
  } catch (e) {
    return { error: 'Could not inject content script: ' + (e?.message || String(e)) };
  }

  try {
    const resp = await chrome.tabs.sendMessage(tab.id, { type: 'TOOL_CALL', name, args: args || {} });
    if (!resp) return { error: 'Content script returned no response.' };
    if (!resp.ok) return { error: resp.error || 'Content-script tool failed.' };
    return resp.data;
  } catch (e) {
    return { error: 'Transport error: ' + (e?.message || String(e)) };
  }
}

// ---------------------------------------------------------------
// safeCalculate — shunting-yard evaluator. No eval(), no Function().
// ---------------------------------------------------------------
function safeCalculate(expr) {
  if (typeof expr !== 'string' || !expr.trim()) return { error: 'Expression must be a non-empty string.' };
  if (expr.length > 200) return { error: 'Expression too long (max 200 chars).' };
  if (!/^[\d\s+\-*/().%,]+$/.test(expr)) {
    return { error: 'Expression contains unsupported characters. Allowed: digits, + - * / % ( ) . , and spaces.' };
  }

  // Normalize: strip commas (thousand separators), convert "x%" to "(x/100)".
  let clean = expr.replace(/,/g, '').replace(/(\d+(?:\.\d+)?)\s*%/g, '($1/100)');

  try {
    const tokens = tokenize(clean);
    const rpn = toRPN(tokens);
    const result = evalRPN(rpn);
    if (!Number.isFinite(result)) return { error: 'Result is not finite.' };
    // Round long floats to 10 decimals for clean display.
    const rounded = Math.round(result * 1e10) / 1e10;
    return { result: rounded };
  } catch (e) {
    return { error: e?.message || 'Parse error.' };
  }
}

function tokenize(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === ' ') { i++; continue; }
    if (ch >= '0' && ch <= '9' || ch === '.') {
      let j = i;
      while (j < s.length && (s[j] >= '0' && s[j] <= '9' || s[j] === '.')) j++;
      const num = parseFloat(s.slice(i, j));
      if (!Number.isFinite(num)) throw new Error('Invalid number at position ' + i);
      out.push({ t: 'num', v: num });
      i = j;
      continue;
    }
    if ('+-*/()'.indexOf(ch) !== -1) {
      // Handle unary minus: if '-' is at start or follows an operator or '('
      if (ch === '-' && (out.length === 0 || out[out.length - 1].t === 'op' || out[out.length - 1].t === 'lparen')) {
        out.push({ t: 'num', v: 0 }); // rewrite "-x" as "0 - x"
      }
      if (ch === '+' && (out.length === 0 || out[out.length - 1].t === 'op' || out[out.length - 1].t === 'lparen')) {
        i++; continue; // drop unary plus
      }
      if (ch === '(') out.push({ t: 'lparen' });
      else if (ch === ')') out.push({ t: 'rparen' });
      else out.push({ t: 'op', v: ch });
      i++;
      continue;
    }
    throw new Error('Unexpected character: ' + ch);
  }
  return out;
}

function toRPN(tokens) {
  const out = [];
  const ops = [];
  const prec = { '+': 1, '-': 1, '*': 2, '/': 2 };
  for (const tok of tokens) {
    if (tok.t === 'num') out.push(tok);
    else if (tok.t === 'op') {
      while (ops.length) {
        const top = ops[ops.length - 1];
        if (top.t === 'op' && prec[top.v] >= prec[tok.v]) out.push(ops.pop());
        else break;
      }
      ops.push(tok);
    } else if (tok.t === 'lparen') ops.push(tok);
    else if (tok.t === 'rparen') {
      while (ops.length && ops[ops.length - 1].t !== 'lparen') out.push(ops.pop());
      if (!ops.length) throw new Error('Unmatched closing parenthesis.');
      ops.pop();
    }
  }
  while (ops.length) {
    const top = ops.pop();
    if (top.t === 'lparen') throw new Error('Unmatched opening parenthesis.');
    out.push(top);
  }
  return out;
}

function evalRPN(rpn) {
  const stack = [];
  for (const tok of rpn) {
    if (tok.t === 'num') stack.push(tok.v);
    else if (tok.t === 'op') {
      if (stack.length < 2) throw new Error('Malformed expression.');
      const b = stack.pop();
      const a = stack.pop();
      if (tok.v === '+') stack.push(a + b);
      else if (tok.v === '-') stack.push(a - b);
      else if (tok.v === '*') stack.push(a * b);
      else if (tok.v === '/') {
        if (b === 0) throw new Error('Division by zero.');
        stack.push(a / b);
      }
    }
  }
  if (stack.length !== 1) throw new Error('Malformed expression.');
  return stack[0];
}

self.PageSleuth = self.PageSleuth || {};
self.PageSleuth.dispatchTool = dispatchTool;
self.PageSleuth.TOOL_DESCRIPTORS = TOOL_DESCRIPTORS;
