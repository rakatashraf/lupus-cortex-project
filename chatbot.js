/* Lupus Cortex AI Chat.
 *
 * Conversational front end for POST /api/chat (via
 * CortexAnalysis.fetchChat, which reuses the analysis client's apiBase
 * and sends {message, history, report, scenario}). The backend answers
 * grounded in the already-computed model report and returns
 * {answer, sources, suggestions, grounded_in}.
 *
 * The browser invents no environmental values: without a finished
 * analysis the chat asks the user to run one first instead of calling
 * the backend ungrounded. All model/user text is rendered through
 * textContent (never innerHTML), and source links are only created for
 * http(s) URLs.
 */
(function () {
  'use strict';

  const messages = []; // {id, role, kind, content, sources, suggestions, groundedIn, retryText, timestamp}
  let messageSeq = 0;
  let pending = false;
  let initialized = false;
  let listenersBound = false;
  let composing = false; // IME composition in progress
  let greetedAnalysisId = null;

  /* ---------- small helpers ---------- */

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function snapshot() {
    try { return window.CortexAnalysis?.snapshot?.() || null; } catch (_) { return null; }
  }
  function currentReport() { return snapshot()?.analysis || null; }

  function placeName(report) {
    const loc = report?.location || {};
    if (loc.name) return String(loc.name);
    if (Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lon ?? loc.lng))) {
      return `${Number(loc.lat).toFixed(3)}, ${Number(loc.lon ?? loc.lng).toFixed(3)}`;
    }
    return 'the selected location';
  }

  function scoreText(value) {
    const n = Number(value?.score ?? value);
    return Number.isFinite(n) ? `${Math.round(n * 10) / 10}/100` : null;
  }

  function greetingText(report) {
    if (!report) {
      return 'Hi! I can explain the Lupus Cortex analysis for a place — what its scores mean, ' +
        'what is driving them, and what to do next. Run an analysis first (pick a location on ' +
        'the dashboard and let it finish), then ask me anything about it.';
    }
    const bits = [];
    const overall = scoreText(report.overall ?? report.overall_score);
    const hwi = scoreText(report.hwi);
    if (overall) bits.push(`Overall ${overall}`);
    if (hwi) bits.push(`HWI ${hwi}`);
    const scores = bits.length ? ` (${bits.join(', ')})` : '';
    return `Hi! I have the analysis for ${placeName(report)} loaded${scores}. ` +
      'Ask me what is hurting this place most, why a score is low, or what to fix first.';
  }

  /* ---------- safe rich-text rendering ----------
   * Paragraphs, bullet/numbered lists, **bold**, `code`, bare http(s)
   * URLs, and [n] citations linked to the response's sources. Everything
   * is built from text nodes, so markup in an answer can never execute. */

  function safeUrl(value) {
    if (typeof value !== 'string') return null;
    try {
      const url = new URL(value.trim());
      return (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : null;
    } catch (_) { return null; }
  }

  function sourceUrl(source) {
    if (typeof source === 'string') return safeUrl(source);
    return safeUrl(source?.url || source?.link || source?.href);
  }

  function appendInline(parent, text, sources) {
    const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[\d+\]|https?:\/\/[^\s<>"')\]]+)/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > last) parent.appendChild(document.createTextNode(text.slice(last, match.index)));
      const token = match[0];
      if (token.startsWith('**')) {
        parent.appendChild(el('strong', null, token.slice(2, -2)));
      } else if (token.startsWith('`')) {
        parent.appendChild(el('code', null, token.slice(1, -1)));
      } else if (token.startsWith('[')) {
        const n = Number(token.slice(1, -1));
        const url = sources && sources[n - 1] ? sourceUrl(sources[n - 1]) : null;
        if (url) {
          const a = el('a', 'chat-citation', token);
          a.setAttribute('href', url);
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(token));
        }
      } else {
        const url = safeUrl(token);
        if (url) {
          const a = el('a', null, token);
          a.setAttribute('href', url);
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(token));
        }
      }
      last = match.index + token.length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function renderRichText(container, text, sources) {
    const lines = String(text || '').split('\n');
    let paragraph = null;
    let list = null;
    const flushParagraph = () => { paragraph = null; };
    const flushList = () => { list = null; };
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) { flushParagraph(); flushList(); continue; }
      const bullet = line.match(/^[-•*]\s+(.*)$/);
      const numbered = line.match(/^\d+[.)]\s+(.*)$/);
      const heading = line.match(/^#{1,4}\s+(.*)$/);
      if (bullet || numbered) {
        flushParagraph();
        const tag = numbered ? 'ol' : 'ul';
        if (!list || list.tagName !== tag.toUpperCase()) {
          list = el(tag, 'chat-list');
          container.appendChild(list);
        }
        const item = el('li');
        appendInline(item, (bullet || numbered)[1], sources);
        list.appendChild(item);
      } else if (heading) {
        flushParagraph(); flushList();
        const p = el('p', 'chat-heading');
        appendInline(p, heading[1], sources);
        container.appendChild(p);
      } else {
        flushList();
        if (!paragraph) {
          paragraph = el('p');
          container.appendChild(paragraph);
        } else {
          paragraph.appendChild(document.createElement('br'));
        }
        appendInline(paragraph, line, sources);
      }
    }
    if (!container.childNodes.length) container.appendChild(el('p', null, String(text || '')));
  }

  function groundedText(groundedIn) {
    if (!groundedIn) return null;
    if (typeof groundedIn === 'string') return groundedIn.trim() || null;
    if (Array.isArray(groundedIn)) {
      const parts = groundedIn.map(v => (typeof v === 'string' ? v : v?.label || v?.name)).filter(Boolean);
      return parts.length ? parts.join(', ') : null;
    }
    if (typeof groundedIn === 'object') {
      const parts = Object.entries(groundedIn).filter(([, v]) => v).map(([k]) => k.replace(/_/g, ' '));
      return parts.length ? parts.join(', ') : null;
    }
    return null;
  }

  function renderSources(parent, sources) {
    if (!Array.isArray(sources) || !sources.length) return;
    const box = el('div', 'chat-sources');
    box.appendChild(el('div', 'chat-sources-title', 'Sources'));
    const list = el('ol', 'chat-sources-list');
    sources.forEach(source => {
      const item = el('li');
      const url = sourceUrl(source);
      const title = (typeof source === 'string' ? source : source?.title || source?.name || source?.publisher || source?.source || url || 'Source');
      if (url) {
        const a = el('a', null, String(title));
        a.setAttribute('href', url);
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        item.appendChild(a);
      } else {
        item.appendChild(document.createTextNode(String(title)));
      }
      const meta = typeof source === 'object' && source
        ? [source.publisher || source.source, source.date || source.published_at].filter(Boolean).join(' · ')
        : '';
      if (meta && meta !== String(title)) item.appendChild(el('span', 'chat-source-meta', ` — ${meta}`));
      list.appendChild(item);
    });
    box.appendChild(list);
    parent.appendChild(box);
  }

  /* ---------- rendering ---------- */

  function renderMessages() {
    const container = document.getElementById('chatMessages');
    if (!container) return;
    container.replaceChildren();
    for (const message of messages) {
      const item = el('div', `chat-message ${message.role}${message.kind === 'error' ? ' chat-error' : ''}`);
      item.appendChild(el('div', 'message-icon', message.role === 'user' ? 'You' : 'AI'));
      const content = el('div', 'message-content');
      const body = el('div', 'message-body');
      if (message.role === 'user') {
        body.appendChild(el('p', 'chat-plain', message.content));
      } else {
        renderRichText(body, message.content, message.sources);
      }
      const grounded = groundedText(message.groundedIn);
      if (grounded) body.appendChild(el('div', 'chat-grounded', `Grounded in: ${grounded}`));
      renderSources(body, message.sources);
      if (message.kind === 'error' && message.retryText) {
        const retry = el('button', 'quick-btn chat-retry', 'Retry');
        retry.setAttribute('type', 'button');
        retry.disabled = pending;
        retry.addEventListener('click', () => sendMessage(message.retryText, { isRetry: true }));
        body.appendChild(retry);
      }
      content.appendChild(body);
      if (Array.isArray(message.suggestions) && message.suggestions.length) {
        const followups = el('div', 'chat-followups');
        followups.setAttribute('aria-label', 'Suggested follow-up questions');
        for (const suggestion of message.suggestions) {
          const chip = el('button', 'quick-btn chat-followup', suggestion);
          chip.setAttribute('type', 'button');
          chip.disabled = pending;
          chip.addEventListener('click', () => sendMessage(suggestion));
          followups.appendChild(chip);
        }
        content.appendChild(followups);
      }
      content.appendChild(el('div', 'message-time',
        message.timestamp.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })));
      item.appendChild(content);
      container.appendChild(item);
    }
    if (pending) {
      const typing = el('div', 'chat-message assistant chat-typing');
      typing.setAttribute('role', 'status');
      typing.setAttribute('aria-label', 'Assistant is typing');
      typing.appendChild(el('div', 'message-icon', 'AI'));
      const content = el('div', 'message-content');
      const body = el('div', 'message-body chat-typing-body');
      body.appendChild(el('span', 'chat-typing-label', 'Thinking'));
      for (let i = 0; i < 3; i++) body.appendChild(el('span', 'chat-typing-dot'));
      content.appendChild(body);
      typing.appendChild(content);
      container.appendChild(typing);
    }
    container.scrollTop = container.scrollHeight;
  }

  function setPending(value) {
    pending = value;
    const input = document.getElementById('chatInput');
    const send = document.getElementById('sendChatBtn');
    if (input) input.disabled = value;
    if (send) {
      send.disabled = value;
      send.textContent = value ? 'Sending…' : 'Send';
    }
    document.querySelectorAll('.quick-btn').forEach(btn => { btn.disabled = value; });
    renderMessages();
    if (!value && input) input.focus();
  }

  function addMessage(role, content, extra = {}) {
    const message = {
      id: ++messageSeq, role, kind: extra.kind || 'chat', content,
      sources: extra.sources || [], suggestions: extra.suggestions || [],
      groundedIn: extra.groundedIn ?? null, retryText: extra.retryText || null,
      timestamp: new Date(),
    };
    messages.push(message);
    return message;
  }

  /* Prior real turns only — greeting, notices and errors never go back
   * to the backend as conversation history. */
  function buildHistory(excludeId) {
    return messages
      .filter(m => m.kind === 'chat' && m.id !== excludeId)
      .slice(-12)
      .map(m => ({ role: m.role, content: m.content }));
  }

  /* ---------- sending ---------- */

  async function sendMessage(rawText, options = {}) {
    if (pending) return;
    const input = document.getElementById('chatInput');
    const text = String(rawText ?? input?.value ?? '').trim();
    if (!text) return;
    if (input && rawText === undefined) input.value = '';

    let userMessage;
    if (options.isRetry) {
      /* Reuse the existing user bubble; drop the stale error so the
       * retried answer lands in its place. */
      const errAt = messages.findIndex(m => m.kind === 'error' && m.retryText === text);
      if (errAt >= 0) messages.splice(errAt, 1);
      userMessage = [...messages].reverse().find(m => m.role === 'user' && m.content === text);
      if (!userMessage) userMessage = addMessage('user', text);
    } else {
      userMessage = addMessage('user', text);
    }

    if (!currentReport()) {
      addMessage('assistant',
        'I do not have an analysis to ground that in yet — run an analysis first: pick a ' +
        'location on the dashboard and let it finish, then ask me again and I will answer ' +
        'from its scores and evidence.',
        { kind: 'notice' });
      renderMessages();
      return;
    }
    if (typeof window.CortexAnalysis?.fetchChat !== 'function') {
      addMessage('assistant', 'The chat service is not available right now. Please try again in a moment.',
        { kind: 'error', retryText: text });
      renderMessages();
      return;
    }

    const history = buildHistory(userMessage.id);
    setPending(true);
    try {
      const data = await window.CortexAnalysis.fetchChat(text, history);
      addMessage('assistant', data.answer, {
        sources: data.sources, suggestions: data.suggestions, groundedIn: data.grounded_in,
      });
    } catch (error) {
      addMessage('assistant',
        error?.message || 'Something went wrong reaching the chat service. Please try again.',
        { kind: 'error', retryText: text });
    } finally {
      setPending(false);
    }
  }

  /* ---------- greeting lifecycle ---------- */

  function ensureGreeting() {
    const report = currentReport();
    const greeting = messages.find(m => m.kind === 'greeting');
    if (!greeting) {
      const message = addMessage('assistant', greetingText(report), { kind: 'greeting' });
      messages.splice(messages.indexOf(message), 1);
      messages.unshift(message);
      greetedAnalysisId = report?.analysis_id ?? null;
    } else if (!messages.some(m => m.role === 'user')) {
      greeting.content = greetingText(report);
      greetedAnalysisId = report?.analysis_id ?? null;
    }
  }

  function onAnalysisReady(event) {
    if (!initialized) return; // initChatbot greets from the live snapshot
    const report = event?.detail || currentReport();
    if (!report) return;
    if (!messages.some(m => m.role === 'user')) {
      ensureGreeting();
      renderMessages();
    } else if (report.analysis_id && report.analysis_id !== greetedAnalysisId) {
      greetedAnalysisId = report.analysis_id;
      addMessage('assistant',
        `Analysis ready for ${placeName(report)} — now I can answer from its scores. What would you like to know?`,
        { kind: 'notice' });
      renderMessages();
    }
  }

  /* ---------- styles (scoped, injected once) ---------- */

  function injectStyles() {
    if (document.getElementById('lupus-chat-styles')) return;
    const style = el('style');
    style.id = 'lupus-chat-styles';
    style.textContent = [
      '.chat-message .message-icon{font-size:12px;font-weight:700}',
      '.message-body{background:rgba(15,23,42,.8);border:1px solid var(--border-soft,#1e293b);border-radius:12px;padding:12px 16px;font-size:14px;line-height:1.6}',
      '.chat-message.user .message-body{background:var(--accent-soft,rgba(56,189,248,.15));border-color:rgba(56,189,248,.6)}',
      '.message-body p{margin:0 0 8px;padding:0;background:none;border:none;white-space:pre-wrap;overflow-wrap:anywhere}',
      '.message-body p:last-child{margin-bottom:0}',
      '.message-body .chat-heading{font-weight:700}',
      '.message-body .chat-list{margin:0 0 8px;padding-left:20px}',
      '.message-body .chat-list li{margin:2px 0;overflow-wrap:anywhere}',
      '.message-body a{color:var(--accent,#38bdf8)}',
      '.message-body .chat-citation{font-size:11px;vertical-align:super;text-decoration:none;margin-left:1px}',
      '.chat-grounded{margin-top:10px;font-size:11px;color:var(--muted,#94a3b8)}',
      '.chat-sources{margin-top:10px;border-top:1px solid var(--border-soft,#1e293b);padding-top:8px}',
      '.chat-sources-title{font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--muted,#94a3b8);margin-bottom:4px}',
      '.chat-sources-list{margin:0;padding-left:18px;font-size:12px}',
      '.chat-sources-list li{margin:2px 0;overflow-wrap:anywhere}',
      '.chat-source-meta{color:var(--muted,#94a3b8)}',
      '.chat-followups{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}',
      '.chat-error .message-body{border-color:rgba(248,113,113,.55)}',
      '.chat-retry{margin-top:10px}',
      '.quick-btn:disabled,#chatInput:disabled,#sendChatBtn:disabled{opacity:.55;cursor:not-allowed}',
      '.chat-typing-body{display:flex;align-items:center;gap:5px;color:var(--muted,#94a3b8)}',
      '.chat-typing-dot{width:6px;height:6px;border-radius:50%;background:var(--accent,#38bdf8);animation:lupus-chat-blink 1.2s infinite}',
      '.chat-typing-dot:nth-of-type(3){animation-delay:.2s}',
      '.chat-typing-dot:nth-of-type(4){animation-delay:.4s}',
      '@keyframes lupus-chat-blink{0%,80%,100%{opacity:.25}40%{opacity:1}}',
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  /* ---------- init ---------- */

  function initChatbot() {
    injectStyles();
    const container = document.getElementById('chatMessages');
    if (container) {
      container.setAttribute('role', 'log');
      container.setAttribute('aria-live', 'polite');
      container.setAttribute('aria-label', 'Chat conversation');
    }
    ensureGreeting();
    initialized = true;
    renderMessages();
    if (listenersBound) return;
    listenersBound = true;

    const send = document.getElementById('sendChatBtn');
    const input = document.getElementById('chatInput');
    if (send) send.addEventListener('click', () => sendMessage());
    if (input) {
      input.addEventListener('compositionstart', () => { composing = true; });
      input.addEventListener('compositionend', () => { composing = false; });
      input.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        /* IME guard: Enter that confirms a composition must not send. */
        if (composing || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        sendMessage();
      });
    }
    document.querySelectorAll('.quick-btn[data-prompt]').forEach(btn => {
      btn.addEventListener('click', () => sendMessage(btn.getAttribute('data-prompt')));
    });
  }

  window.addEventListener('cortex:analysis-ready', onAnalysisReady);
  window.initChatbot = initChatbot;
  window.sendMessage = sendMessage;
  window.CortexChat = { initChatbot, sendMessage, messages: () => [...messages] };
}());
