// PageSleuth agent loop.
//
// The loop is:
//   history = [system, user]
//   repeat up to maxIterations:
//     prompt  = flattenHistory(history)
//     text    = callGemini(prompt)
//     parsed  = parseAgentResponse(text)   // { thought, tool? , final_answer? }
//     emit steps to onStep (popup renders live)
//     if tool:    result = dispatchTool(...); history.push(result as user msg); loop
//     if final:   return finalAnswer
//
// Every LLM call carries the FULL conversation history — the assignment
// requirement "each query stores ALL past interaction" is literal here.

const SYSTEM_PROMPT = `You are PageSleuth, an AI research agent that answers questions about the user's CURRENT WEB PAGE.

You work iteratively: think, call a tool, read the result, and decide the next step.

You have access to exactly three tools:

1. extract_current_page()
   Returns { title, url, siteName, wordCount, text } for the current tab.
   \`text\` is the cleaned article body (up to ~40 000 chars).
   Call this FIRST if you need any content from the page.

2. search_in_page(query, max_results?)
   Returns { matches: [{ snippet, selector_hint }] }.
   Use this to locate specific phrases or keywords inside the page text
   without re-extracting the whole page. \`query\` is case-insensitive substring.

3. calculate(expression)
   Returns { result } for safe arithmetic.
   Supports + - * / % and parentheses. Example: "4500 * 0.20", "(100 + 50) / 2".
   ALWAYS use this for numeric computation — never do arithmetic in your head.

OUTPUT FORMAT — on EVERY turn, respond with EXACTLY ONE JSON object and NOTHING ELSE.
No markdown code fences. No prose before or after. No comments.

Two shapes are allowed:

A) Call a tool:
{ "thought": "<one short sentence explaining why this tool>", "tool": { "name": "<tool_name>", "args": { "<arg_name>": <value> } } }

B) Provide the final answer:
{ "thought": "<one short sentence wrapping up>", "final_answer": "<the user-facing answer, in prose>" }

RULES:
- Always include "thought" — it is how the user sees your reasoning.
- Do not repeat an identical tool call with identical args twice in a row.
- If a tool returns { "error": ... }, decide whether to retry with different args or stop with final_answer.
- Cite evidence from the page. Quote short spans when helpful.
- You have at most 8 turns. If you approach the cap, provide the best final_answer you can.
- For numbers, prefer calling calculate over estimating.`;

function flattenHistory(history) {
  const parts = [];
  for (const msg of history) {
    if (msg.role === 'system') parts.push('[SYSTEM]\n' + msg.content);
    else if (msg.role === 'user') parts.push('[USER]\n' + msg.content);
    else if (msg.role === 'assistant') parts.push('[ASSISTANT]\n' + msg.content);
  }
  return parts.join('\n\n') + '\n\n[ASSISTANT]\n';
}

function parseAgentResponse(rawText) {
  if (typeof rawText !== 'string') throw new Error('LLM response is not a string.');
  let text = rawText.trim();

  // Strip markdown code fences: ```json ... ``` or ``` ... ```
  if (text.startsWith('```')) {
    const lines = text.split('\n');
    // drop first line (``` or ```json)
    lines.shift();
    // drop trailing ``` if present
    if (lines.length && lines[lines.length - 1].trim() === '```') lines.pop();
    text = lines.join('\n').trim();
  }

  // As a last resort, find the first { ... } block.
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('Could not find a JSON object in the response.');
    parsed = JSON.parse(match[0]);
  }

  if (typeof parsed !== 'object' || parsed === null) throw new Error('Parsed response is not an object.');
  if (typeof parsed.thought !== 'string' || !parsed.thought.trim()) {
    throw new Error('Response is missing a "thought" string.');
  }

  const hasFinal = typeof parsed.final_answer === 'string' && parsed.final_answer.trim();
  const hasTool = parsed.tool && typeof parsed.tool === 'object' &&
    typeof parsed.tool.name === 'string';

  if (hasFinal && hasTool) throw new Error('Response has both "tool" and "final_answer". Pick one.');
  if (!hasFinal && !hasTool) throw new Error('Response must contain either "tool" or "final_answer".');

  if (hasTool && typeof parsed.tool.args !== 'object') {
    // default to empty object if missing
    parsed.tool.args = {};
  }

  return parsed;
}

async function runAgent({ userQuery, apiKey, model, maxIterations, onStep, shouldStop }) {
  const callGemini = self.PageSleuth.callGemini;
  const dispatchTool = self.PageSleuth.dispatchTool;

  const history = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'User question: ' + userQuery }
  ];

  const emit = (step) => { try { onStep(step); } catch (_) {} };
  const safeStop = () => { try { return shouldStop(); } catch (_) { return false; } };

  let iter = 0;
  while (iter < maxIterations) {
    if (safeStop()) { emit({ type: 'stopped' }); return { stopped: true, iterations: iter }; }
    iter++;

    const prompt = flattenHistory(history);

    // The student needs these logs for the submission. Group per iteration so
    // the console stays readable.
    console.group('PageSleuth iter ' + iter);
    console.log('--- PROMPT ---');
    console.log(prompt);

    emit({ type: 'llm-call', iteration: iter });

    let text, usage;
    try {
      const r = await callGemini({ apiKey, model, prompt, temperature: 0.2, maxOutputTokens: 1024 });
      text = r.text;
      usage = r.usage;
    } catch (e) {
      console.error('LLM error:', e);
      console.groupEnd();
      emit({ type: 'error', iteration: iter, message: e?.message || String(e) });
      return { stopped: false, error: e?.message || String(e), iterations: iter };
    }

    console.log('--- RAW RESPONSE ---');
    console.log(text);
    if (usage) console.log('--- USAGE ---', usage);

    emit({ type: 'llm-usage', iteration: iter, usage });

    let parsed;
    try {
      parsed = parseAgentResponse(text);
    } catch (e) {
      console.warn('Parse error:', e.message);
      console.groupEnd();
      emit({ type: 'parse-error', iteration: iter, text, message: e.message });
      // Push the bad response + a repair message, try again.
      history.push({ role: 'assistant', content: text });
      history.push({
        role: 'user',
        content: 'Your previous response was not valid. ' + e.message +
          ' Respond again with EXACTLY ONE JSON object in the required format (either with "tool" or with "final_answer") and NOTHING else.'
      });
      continue;
    }

    // Store the raw assistant response verbatim so the next turn sees it.
    history.push({ role: 'assistant', content: text });

    emit({ type: 'thought', iteration: iter, text: parsed.thought });

    if (parsed.final_answer) {
      console.log('--- FINAL ANSWER ---');
      console.log(parsed.final_answer);
      console.groupEnd();
      emit({ type: 'final-answer', iteration: iter, text: parsed.final_answer });
      return { finalAnswer: parsed.final_answer, iterations: iter };
    }

    const { name, args } = parsed.tool;
    emit({ type: 'tool-call', iteration: iter, name, args });
    console.log('--- TOOL CALL ---', name, args);

    let result;
    try {
      result = await dispatchTool(name, args);
    } catch (e) {
      result = { error: e?.message || String(e) };
    }

    console.log('--- TOOL RESULT ---', result);
    console.groupEnd();

    emit({ type: 'tool-result', iteration: iter, name, result });

    const resultJson = JSON.stringify(result);
    history.push({
      role: 'user',
      content: 'Tool result for `' + name + '`:\n' + resultJson.slice(0, 20000) +
        (resultJson.length > 20000 ? '\n\n[TRUNCATED — response was ' + resultJson.length + ' chars]' : '')
    });
  }

  emit({ type: 'max-iterations', limit: maxIterations });
  return { stopped: false, maxHit: true, iterations: iter };
}

self.PageSleuth = self.PageSleuth || {};
self.PageSleuth.runAgent = runAgent;
self.PageSleuth.SYSTEM_PROMPT = SYSTEM_PROMPT;
self.PageSleuth.parseAgentResponse = parseAgentResponse;
self.PageSleuth.flattenHistory = flattenHistory;
