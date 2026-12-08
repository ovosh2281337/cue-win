// Gemini AI Studio + OpenAI-compatible streaming client for Cue Windows.

let genAiModulePromise = null;
async function getGoogleGenAI() {
  if (!genAiModulePromise) {
    genAiModulePromise = import('@google/genai');
  }
  const mod = await genAiModulePromise;
  return mod.GoogleGenAI;
}

const CURRENT_GEMINI_DEFAULT = 'gemini-3.5-flash-lite';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const DECISION_MODEL = 'gemini-decision-1';
const DEAD_GEMINI_MODEL_RE = /^gemini-(1\.0|1\.5|2\.0)(?:-|$)/i;
const OPENAI_COMPLETION_TOKENS_MODEL_RE = /^(?:o[134]|gpt-5)(?:[-.]|$)/i;
const RETRY_503_DELAYS_MS = [250, 550, 1000];
const TRIVIAL_UTTERANCE_RE =
  /^(угу|угум|ага|да|нет|ок|окей|понял|поняла|понятно|ясно|хорошо|ладно|спасибо|алло|слышно|привет|пока|здравствуйте|момент|секунду|так|ну|эм+|ээ+)$/i;

function getErrorSignature(error) {
  const status = Number(error && (error.status || error.statusCode || error.response?.status)) || 0;
  const code = String((error && (error.code || error.error?.code)) || '');
  const rawMessage = (error && (error.message || String(error))) || '';
  const text = `${rawMessage} ${status || ''} ${code}`.toLowerCase();
  return { status, code, rawMessage, text };
}

function isAuthError(error) {
  const { status, text } = getErrorSignature(error);
  return status === 401 || status === 403 || /invalid api key|incorrect api key|unauthorized|forbidden|authentication/i.test(text);
}

function isQuotaError(error) {
  const { status, code, text } = getErrorSignature(error);
  return status === 429 || code === '429' || code === 'RESOURCE_EXHAUSTED' ||
    /quota|rate limit|exceeded your current quota|resource_exhausted|too many requests|insufficient_quota/i.test(text);
}

function isNotFoundError(error) {
  const { status, code, text } = getErrorSignature(error);
  return status === 404 || code === '404' || /\b404\b|is not found for api version|model not found|does not exist/i.test(text);
}

function isServiceUnavailableError(error) {
  const { status, code, text } = getErrorSignature(error);
  return status === 502 || status === 503 || status === 504 ||
    code === '502' || code === '503' || code === '504' || code === 'UNAVAILABLE' ||
    /\b50[234]\b|high demand|overloaded|service unavailable|bad gateway|gateway timeout|unavailable/i.test(text);
}

function isTransientNetworkError(error) {
  const { code, text } = getErrorSignature(error);
  return code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAI_AGAIN' || code === 'ECONNREFUSED' ||
    /fetch failed|network|socket hang up|econnreset|etimedout/i.test(text);
}

function isAbortedError(error, signal) {
  return !!(signal?.aborted || (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')));
}

function extractRetryDelaySeconds(rawMessage) {
  const match = /retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)\s*s/i.exec(String(rawMessage || ''));
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function extractOpenAIErrorMessage(rawText, status) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return `HTTP ${status || 'error'}`;
  try {
    const parsed = JSON.parse(trimmed);
    const msg =
      (parsed && parsed.error && (parsed.error.message || parsed.error.code)) ||
      (parsed && parsed.message) ||
      (typeof parsed?.detail === 'string' ? parsed.detail : '');
    if (msg) return String(msg).slice(0, 280);
  } catch (_) {}
  return trimmed.slice(0, 280);
}

function normalizeOpenAIEndpoint(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) throw new Error('Не указан Base URL для OpenAI-совместимого API.');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Некорректный Base URL "${raw}". Укажи полный URL, например https://api.openai.com/v1.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Некорректный протокол в Base URL "${raw}". Используй http:// или https://.`);
  }
  const clean = raw.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

function isLocalBaseUrl(baseUrl) {
  try {
    const u = new URL(String(baseUrl || '').trim());
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0';
  } catch {
    return false;
  }
}

function extractHostLabel(baseUrl) {
  try {
    const u = new URL(String(baseUrl || '').trim());
    return u.host || 'OpenAI API';
  } catch {
    return 'OpenAI API';
  }
}

function formatProviderErrorMessage(error, model, provider = 'gemini', providerLabel = '') {
  const { status, rawMessage } = getErrorSignature(error);
  const label = providerLabel || (provider === 'openai' ? 'OpenAI API' : 'Gemini');
  if (isAuthError(error)) {
    return `Ошибка авторизации ${label} (${status || '401'}). Проверь API ключ в Настройках (Ctrl+,).`;
  }
  if (isQuotaError(error)) {
    const retrySeconds = extractRetryDelaySeconds(rawMessage);
    const waitHint = retrySeconds ? ` Подожди ~${Math.ceil(retrySeconds)} с` : ' Подожди пару секунд';
    return `Исчерпан лимит запросов ${label} (429).${waitHint} и повтори попытку.`;
  }
  if (isServiceUnavailableError(error)) {
    return `Сервер ${label} (${model}) временно недоступен (${status || 503}). Автоповторы не пробились — повтори запрос.`;
  }
  if (isNotFoundError(error)) {
    if (provider === 'openai') {
      return `Модель "${model}" или эндпоинт ${label} не найдены (404). Проверь Base URL и имя модели в Настройках.`;
    }
    return `Модель Gemini "${model}" недоступна (404). Проверь имя модели в Настройках или оставь ${CURRENT_GEMINI_DEFAULT}.`;
  }
  return rawMessage || `Неизвестная ошибка ${label}.`;
}

function waitWithSignal(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function stripDataUrl(dataUrl) {
  const m = /^data:(.+?);base64,(.*)$/s.exec(dataUrl || '');
  return m ? { mime: m[1], b64: m[2] } : null;
}

function sanitizeTurns(turns) {
  const valid = new Set(['user', 'assistant']);
  return (turns || []).filter((t) => valid.has(t.role)).map((t) => ({ role: t.role, text: String(t.text || '') }));
}

function buildCombinedSignal(signal, timeoutMs) {
  const ac = new AbortController();
  let abortedByCaller = false;
  const onCallerAbort = () => {
    abortedByCaller = true;
    ac.abort(signal?.reason);
  };
  if (signal) {
    if (signal.aborted) {
      abortedByCaller = true;
      ac.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  const timer = timeoutMs > 0 ? setTimeout(() => ac.abort(new Error('Request timeout')), timeoutMs) : null;
  return {
    signal: ac.signal,
    wasAbortedByCaller: () => abortedByCaller,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onCallerAbort);
    },
  };
}

function extractShortTitle(rawText, fallback = 'Вопрос') {
  let clean = String(rawText || '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'«»\-–—]+|[\s"'«»]+$/g, '')
    .trim();
  if (!clean) return fallback;

  // Strip common conversational openers so the pill highlights the actual topic
  clean = clean.replace(
    /^(?:(?:а|ну|и|так)\s+)*(?:скажи|подскажи|расскажи|объясни|поясни|ответь|можешь(?:\s+ли)?\s+(?:рассказать|сказать|подсказать|объяснить)|давай\s+поговорим|слушай|смотри|вот\s+такой\s+вопрос|а\s+что\s+насчёт|что\s+касается)(?:\s+(?:пожалуйста|мне|нам|кратко|подробнее|про|о|об|за))*\s*[,:\-—]?\s*/i,
    ''
  ).trim() || clean;

  clean = clean.charAt(0).toUpperCase() + clean.slice(1);
  if (clean.length <= 28) return clean;
  const slice = clean.slice(0, 28);
  const lastSpace = slice.lastIndexOf(' ');
  const trimmed = (lastSpace >= 14 ? slice.slice(0, lastSpace) : slice).replace(/[,:;.\-–—\s]+$/, '');
  return (trimmed || slice) + '…';
}

function shouldSkipDecisionCheck(utterance) {
  const clean = String(utterance || '').replace(/[?!.,;:\-–—…"'«»()[\]{}]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length < 3) return true;
  if (TRIVIAL_UTTERANCE_RE.test(clean)) return true;
  return false;
}

async function decideAutoTurn({
  apiKey,
  channel = 'them',
  utterance,
  recentTurns = [],
  activeTopic = '',
  signal,
  endpoint = DECISIONS_ENDPOINT,
  fetchImpl = fetch,
}) {
  if (!apiKey) {
    throw new Error('Не задан Gemini API Key.');
  }
  if (shouldSkipDecisionCheck(utterance)) {
    return {
      skipped: true,
      needsAnswer: false,
      isFollowup: false,
      needsScreen: false,
      scores: { needsAnswer: 0, isFollowup: 0, needsScreen: 0 },
      ms: 0,
    };
  }

  const speakerLabel = channel === 'you' ? 'Я (микрофон)' : 'Собеседник (наушники)';
  const recentBlock = (recentTurns || [])
    .slice(-8)
    .map((t) => `${t.channel === 'you' ? 'Я' : 'Собеседник'}: ${t.text}`)
    .join('\n')
    .slice(-1800);

  const parts = [];
  if (recentBlock) parts.push(`Недавний диалог:\n${recentBlock}`);
  if (activeTopic) parts.push(`Текущая активная тема ответа: ${activeTopic}`);
  parts.push(`Только что завершённая реплика — ${speakerLabel}:\n"${String(utterance || '').trim()}"`);
  const input = parts.join('\n\n');

  const questions = {
    needs_answer: {
      type: 'noul',
      instructions:
        "Does this latest utterance ask a real question, introduce a technical topic/problem to explain, request code/SQL/architecture help, or pose an interview prompt that needs an AI answer? Answer NO for filler, greetings, confirmations ('ок', 'понял', 'давай дальше'), or when speaker 'Я' is simply answering someone else without asking a question or needing help.",
    },
    needs_screen: {
      type: 'noul',
      instructions:
        "Does the latest utterance refer to code, an error, diagram, SQL query, UI, or task currently visible on screen ('на экране', 'тут', 'здесь', 'эта функция', 'посмотри на код')?",
    },
  };
  if (activeTopic) {
    questions.is_followup = {
      type: 'noul',
      instructions:
        'Answer YES ONLY if this latest utterance directly clarifies, narrows, or asks a follow-up question on the exact same technical topic shown above (e.g. "а какие минусы?", "а почему так?", "как это работает внутри?"). Answer NO if it asks a new independent question or switches to another topic.',
    };
  }

  const started = Date.now();
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const reqGuard = buildCombinedSignal(signal, 4500);
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: DECISION_MODEL, input, questions }),
        signal: reqGuard.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(text || `Decisions HTTP ${res.status}`);
        err.status = res.status;
        if (attempt === 0 && isServiceUnavailableError(err) && !reqGuard.wasAbortedByCaller()) {
          lastError = err;
          await waitWithSignal(180, signal);
          continue;
        }
        throw err;
      }
      const payload = await res.json();
      const ans = (payload && payload.answers) || {};
      const readNoul = (item) => {
        if (!item || typeof item !== 'object') return 0;
        if (typeof item.noul === 'number') return item.noul;
        if (typeof item.probability === 'number') return item.probability;
        return item.value ? 1 : 0;
      };
      const probAnswer = readNoul(ans.needs_answer);
      const probFollowup = activeTopic ? readNoul(ans.is_followup) : 0;
      const probScreen = readNoul(ans.needs_screen);
      return {
        skipped: false,
        needsAnswer: probAnswer >= 0.55,
        isFollowup: !!activeTopic && probFollowup >= 0.65,
        needsScreen: probScreen >= 0.65,
        scores: {
          needsAnswer: probAnswer,
          isFollowup: probFollowup,
          needsScreen: probScreen,
        },
        ms: Date.now() - started,
      };
    } catch (err) {
      if (isAbortedError(err, signal) || reqGuard.wasAbortedByCaller()) throw err;
      lastError = err;
      if (attempt === 0 && (isServiceUnavailableError(err) || isTransientNetworkError(err))) {
        await waitWithSignal(180, signal);
        continue;
      }
      throw err;
    } finally {
      reqGuard.cleanup();
    }
  }
  throw lastError || new Error('Decisions request failed');
}

async function streamGemini({
  apiKey,
  model,
  system,
  turns,
  imageDataUrl,
  maxTokens,
  onToken,
  onRetry,
  signal,
  retryDelaysMs = RETRY_503_DELAYS_MS,
  streamFactory = null,
}) {
  const contents = turns.map((t, i) => {
    const last = i === turns.length - 1;
    const parts = [{ text: t.text }];
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      if (img) parts.push({ inlineData: { mimeType: img.mime, data: img.b64 } });
    }
    return { role: t.role === 'assistant' ? 'model' : 'user', parts };
  });

  const maxAttempts = 1 + retryDelaysMs.length;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let emittedAnyToken = false;
    try {
      let stream;
      if (typeof streamFactory === 'function') {
        stream = await streamFactory({ apiKey, model, contents, system, maxTokens, signal, attempt });
      } else {
        const GoogleGenAI = await getGoogleGenAI();
        const ai = new GoogleGenAI({ apiKey });
        const config = { systemInstruction: system, maxOutputTokens: maxTokens };
        if (signal) config.abortSignal = signal;
        stream = await ai.models.generateContentStream({ model, contents, config });
      }

      let full = '';
      for await (const chunk of stream) {
        if (signal && signal.aborted) break;
        const t = chunk && chunk.text;
        if (t) {
          emittedAnyToken = true;
          full += t;
          onToken(t);
        }
      }

      if (!full.trim() && !signal?.aborted) {
        const emptyErr = new Error('Gemini вернул пустой ответ.');
        emptyErr.code = 'EMPTY_RESPONSE';
        throw emptyErr;
      }
      return full;
    } catch (error) {
      if (isAbortedError(error, signal)) throw error;
      const canRetry =
        attempt < maxAttempts &&
        !emittedAnyToken &&
        (isServiceUnavailableError(error) || isTransientNetworkError(error));
      if (!canRetry) throw error;

      const baseDelay = retryDelaysMs[attempt - 1] ?? 500;
      const delayMs = baseDelay + Math.floor(Math.random() * 80);
      if (typeof onRetry === 'function') {
        onRetry({ attempt, nextAttempt: attempt + 1, maxAttempts, delayMs, error });
      }
      await waitWithSignal(delayMs, signal);
    }
  }
  throw new Error('Gemini stream attempts exhausted.');
}

function extractOpenAITextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (typeof part === 'string') out += part;
      else if (part && typeof part.text === 'string') out += part.text;
    }
    return out;
  }
  return '';
}

function buildOpenAIMessages(system, turns, imageDataUrl) {
  const messages = [];
  if (system && String(system).trim()) {
    messages.push({ role: 'system', content: String(system) });
  }
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const isLast = i === turns.length - 1;
    if (isLast && imageDataUrl && t.role === 'user') {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: t.text },
          { type: 'image_url', image_url: { url: imageDataUrl } },
        ],
      });
    } else {
      messages.push({ role: t.role, content: t.text });
    }
  }
  return messages;
}

function shouldPreferMaxCompletionTokens(baseUrl, model) {
  const host = extractHostLabel(baseUrl).toLowerCase();
  return host === 'api.openai.com' && OPENAI_COMPLETION_TOKENS_MODEL_RE.test(String(model || '').trim());
}

async function streamOpenAICompatible({
  apiKey,
  baseUrl,
  model,
  system,
  turns,
  imageDataUrl,
  maxTokens,
  onToken,
  onRetry,
  signal,
  retryDelaysMs = RETRY_503_DELAYS_MS,
  fetchImpl = fetch,
}) {
  const endpoint = normalizeOpenAIEndpoint(baseUrl);
  const messages = buildOpenAIMessages(system, turns, imageDataUrl);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let useCompletionTokens = shouldPreferMaxCompletionTokens(baseUrl, model);
  let swappedTokenParam = false;
  const maxAttempts = 1 + retryDelaysMs.length;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let emittedAnyToken = false;
    try {
      const body = { model, messages, stream: true };
      if (Number.isFinite(maxTokens) && maxTokens > 0) {
        if (useCompletionTokens) body.max_completion_tokens = maxTokens;
        else body.max_tokens = maxTokens;
      }

      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });

      if (!res.ok) {
        const rawErr = await res.text().catch(() => '');
        const msg = extractOpenAIErrorMessage(rawErr, res.status);
        // Auto-adapt max_tokens <-> max_completion_tokens for newer OpenAI/reasoning endpoints
        if (res.status === 400 && !swappedTokenParam) {
          if (!useCompletionTokens && /max_completion_tokens/i.test(msg)) {
            useCompletionTokens = true;
            swappedTokenParam = true;
            attempt--;
            continue;
          }
          if (useCompletionTokens && /max_completion_tokens/i.test(msg) && /unsupported|unknown|unrecognized/i.test(msg)) {
            useCompletionTokens = false;
            swappedTokenParam = true;
            attempt--;
            continue;
          }
        }
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }

      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
      let full = '';

      if (contentType.includes('application/json')) {
        const payload = await res.json();
        const text = extractOpenAITextContent(payload?.choices?.[0]?.message?.content);
        if (text) {
          emittedAnyToken = true;
          full += text;
          onToken(text);
        }
      } else {
        if (!res.body || typeof res.body.getReader !== 'function') {
          throw new Error('Сервер не вернул поток данных (stream).');
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let doneStream = false;

        const consumeLine = (rawLine) => {
          const line = rawLine.trim();
          if (!line || line.startsWith(':')) return;
          if (!line.startsWith('data:')) return;
          const dataStr = line.slice(5).trim();
          if (!dataStr) return;
          if (dataStr === '[DONE]') {
            doneStream = true;
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(dataStr);
          } catch (_) {
            return;
          }
          if (parsed && parsed.error && !emittedAnyToken) {
            const streamErr = new Error(parsed.error.message || JSON.stringify(parsed.error));
            if (parsed.error.status || parsed.error.code) streamErr.status = Number(parsed.error.status) || 0;
            throw streamErr;
          }
          const choice = parsed?.choices?.[0];
          const text = extractOpenAITextContent(choice?.delta?.content ?? choice?.text ?? '');
          if (text) {
            emittedAnyToken = true;
            full += text;
            onToken(text);
          }
        };

        try {
          while (!doneStream) {
            if (signal && signal.aborted) break;
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const line of lines) {
              consumeLine(line);
              if (doneStream || (signal && signal.aborted)) break;
            }
          }
          buffer += decoder.decode();
          if (!doneStream && !(signal && signal.aborted) && buffer.trim()) {
            for (const line of buffer.split(/\r?\n/)) {
              consumeLine(line);
              if (doneStream) break;
            }
          }
        } finally {
          try { await reader.cancel(); } catch (_) {}
        }
      }

      if (!full.trim() && !signal?.aborted) {
        const emptyErr = new Error(`Модель "${model}" вернула пустой ответ.`);
        emptyErr.code = 'EMPTY_RESPONSE';
        throw emptyErr;
      }
      return full;
    } catch (error) {
      if (isAbortedError(error, signal)) throw error;
      const canRetry =
        attempt < maxAttempts &&
        !emittedAnyToken &&
        (isServiceUnavailableError(error) || isTransientNetworkError(error));
      if (!canRetry) throw error;

      const baseDelay = retryDelaysMs[attempt - 1] ?? 500;
      const delayMs = baseDelay + Math.floor(Math.random() * 80);
      if (typeof onRetry === 'function') {
        onRetry({ attempt, nextAttempt: attempt + 1, maxAttempts, delayMs, error });
      }
      await waitWithSignal(delayMs, signal);
    }
  }
  throw new Error('OpenAI-compatible stream attempts exhausted.');
}

async function decideAutoTurnOpenAI({
  apiKey,
  baseUrl,
  model,
  channel = 'them',
  utterance,
  recentTurns = [],
  activeTopic = '',
  signal,
  fetchImpl = fetch,
}) {
  if (shouldSkipDecisionCheck(utterance)) {
    return {
      skipped: true,
      needsAnswer: false,
      isFollowup: false,
      needsScreen: false,
      scores: { needsAnswer: 0, isFollowup: 0, needsScreen: 0 },
      ms: 0,
    };
  }

  const endpoint = normalizeOpenAIEndpoint(baseUrl);
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const speakerLabel = channel === 'you' ? 'Я (микрофон)' : 'Собеседник (наушники)';
  const recentBlock = (recentTurns || [])
    .slice(-8)
    .map((t) => `${t.channel === 'you' ? 'Я' : 'Собеседник'}: ${t.text}`)
    .join('\n')
    .slice(-1800);

  const parts = [];
  if (recentBlock) parts.push(`Недавний диалог:\n${recentBlock}`);
  if (activeTopic) parts.push(`Текущая активная тема ответа: ${activeTopic}`);
  parts.push(`Только что завершённая реплика — ${speakerLabel}:\n"${String(utterance || '').trim()}"`);

  const systemPrompt =
    'You classify a finished speech utterance during a live technical call/interview. ' +
    'Return ONLY a compact JSON object with boolean keys: {"needs_answer":boolean,"is_followup":boolean,"needs_screen":boolean}. ' +
    'needs_answer=true if the latest utterance asks a real question, introduces a technical topic/problem to explain, requests code/SQL/architecture help, or poses an interview prompt; false for filler, greetings, confirmations, or when speaker "Я" is merely answering someone else. ' +
    'is_followup=true ONLY if activeTopic is provided AND the latest utterance directly clarifies or narrows that exact same topic (false if switching to a new independent topic or if activeTopic is absent). ' +
    'needs_screen=true if the utterance refers to code, error, diagram, SQL, UI, or task currently visible on screen.';

  const started = Date.now();
  let useCompletionTokens = shouldPreferMaxCompletionTokens(baseUrl, model);
  let swappedTokenParam = false;
  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    const reqGuard = buildCombinedSignal(signal, 5000);
    try {
      const body = {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: parts.join('\n\n') },
        ],
        stream: false,
      };
      if (!useCompletionTokens) {
        body.temperature = 0;
        body.max_tokens = 90;
      } else {
        body.max_completion_tokens = 120;
      }

      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: reqGuard.signal,
      });

      if (!res.ok) {
        const rawErr = await res.text().catch(() => '');
        const msg = extractOpenAIErrorMessage(rawErr, res.status);
        if (res.status === 400 && !swappedTokenParam && /max_completion_tokens|temperature/i.test(msg)) {
          useCompletionTokens = !useCompletionTokens;
          swappedTokenParam = true;
          attempt--;
          continue;
        }
        const err = new Error(msg || `Decisions HTTP ${res.status}`);
        err.status = res.status;
        if (attempt === 0 && isServiceUnavailableError(err) && !reqGuard.wasAbortedByCaller()) {
          lastError = err;
          await waitWithSignal(180, signal);
          continue;
        }
        throw err;
      }

      const payload = await res.json();
      const rawText = extractOpenAITextContent(payload?.choices?.[0]?.message?.content).trim();
      const jsonMatch = /\{[\s\S]*\}/.exec(rawText);
      const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : {};
      const needsAnswer = Boolean(parsed.needs_answer);
      const isFollowup = Boolean(activeTopic) && Boolean(parsed.is_followup);
      const needsScreen = Boolean(parsed.needs_screen);
      return {
        skipped: false,
        needsAnswer,
        isFollowup,
        needsScreen,
        scores: {
          needsAnswer: needsAnswer ? 1 : 0,
          isFollowup: isFollowup ? 1 : 0,
          needsScreen: needsScreen ? 1 : 0,
        },
        ms: Date.now() - started,
      };
    } catch (err) {
      if (isAbortedError(err, signal) || reqGuard.wasAbortedByCaller()) throw err;
      lastError = err;
      if (attempt === 0 && (isServiceUnavailableError(err) || isTransientNetworkError(err))) {
        await waitWithSignal(180, signal);
        continue;
      }
      throw err;
    } finally {
      reqGuard.cleanup();
    }
  }
  throw lastError || new Error('OpenAI Decisions request failed');
}

function createLLM(settings) {
  const provider = settings && settings.provider === 'openai' ? 'openai' : 'gemini';
  const keys = (settings && settings.apiKeys) || {};
  const tier = settings && settings.smart ? 'smart' : 'fast';
  const maxTokens = settings && settings.smart ? 1400 : 700;

  if (provider === 'openai') {
    const baseUrl =
      (settings && typeof settings.openaiBaseUrl === 'string' ? settings.openaiBaseUrl.trim() : '') ||
      (process.env.OPENAI_BASE_URL || '').trim() ||
      DEFAULT_OPENAI_BASE_URL;
    let apiKey = (keys.openai || '').trim();
    if (!apiKey && process.env.OPENAI_API_KEY) {
      apiKey = process.env.OPENAI_API_KEY.trim();
    }
    const openaiModels = (settings && settings.models && settings.models.openai) || {};
    const envModel = (process.env.OPENAI_MODEL || '').trim();
    const model = (openaiModels[tier] || '').trim() || envModel || DEFAULT_OPENAI_MODEL;

    let configurationError = '';
    try {
      normalizeOpenAIEndpoint(baseUrl);
    } catch (err) {
      configurationError = err.message;
    }
    if (!configurationError && !apiKey && !isLocalBaseUrl(baseUrl)) {
      configurationError = 'Не задан API Key для OpenAI-совместимого API. Добавь его в Настройки (Ctrl+,) или .env.';
    }
    if (!configurationError && !model) {
      configurationError = 'Не указана модель для OpenAI-совместимого API. Укажи её в Настройках (Ctrl+,).';
    }

    const providerLabel = extractHostLabel(baseUrl);
    const ready = !configurationError && !!model;

    return {
      provider: 'openai',
      providerLabel,
      baseUrl,
      model,
      apiKey,
      ready,
      configurationError,
      async stream(params) {
        if (!ready) throw new Error(configurationError);
        try {
          return await streamOpenAICompatible({
            apiKey,
            baseUrl,
            model,
            maxTokens,
            ...params,
            turns: sanitizeTurns(params.turns),
          });
        } catch (error) {
          if (isAbortedError(error, params.signal)) throw error;
          const err = new Error(formatProviderErrorMessage(error, model, 'openai', providerLabel));
          if (error && error.code) err.code = error.code;
          throw err;
        }
      },
      async decide(params) {
        if (!ready) throw new Error(configurationError);
        return decideAutoTurnOpenAI({ apiKey, baseUrl, model, ...params });
      },
    };
  }

  let apiKey = (keys.gemini || '').trim();
  if (!apiKey && process.env.GEMINI_API_KEY) {
    apiKey = process.env.GEMINI_API_KEY.trim();
  }

  const geminiModels = (settings && settings.models && settings.models.gemini) || {};
  const envModel = (process.env.GEMINI_MODEL || '').trim();
  let model = (geminiModels[tier] || '').trim() || envModel || CURRENT_GEMINI_DEFAULT;
  if (DEAD_GEMINI_MODEL_RE.test(model)) {
    model = envModel || CURRENT_GEMINI_DEFAULT;
  }

  const configurationError = apiKey ? '' : 'Не задан Gemini API Key. Добавь его в Настройки (Ctrl+,) или .env.';
  const ready = !configurationError && !!model;

  return {
    provider: 'gemini',
    providerLabel: 'Gemini',
    model,
    apiKey,
    ready,
    configurationError,
    async stream(params) {
      if (!ready) throw new Error(configurationError);
      try {
        return await streamGemini({
          apiKey,
          model,
          maxTokens,
          ...params,
          turns: sanitizeTurns(params.turns),
        });
      } catch (error) {
        if (isAbortedError(error, params.signal)) throw error;
        const err = new Error(formatProviderErrorMessage(error, model, 'gemini', 'Gemini'));
        if (error && error.code) err.code = error.code;
        throw err;
      }
    },
    async decide(params) {
      if (!apiKey) throw new Error(configurationError);
      return decideAutoTurn({ apiKey, ...params });
    },
  };
}

module.exports = {
  createLLM,
  decideAutoTurn,
  decideAutoTurnOpenAI,
  extractHostLabel,
  extractShortTitle,
  formatProviderErrorMessage,
  isLocalBaseUrl,
  isQuotaError,
  isServiceUnavailableError,
  normalizeOpenAIEndpoint,
  streamGemini,
  streamOpenAICompatible,
  CURRENT_GEMINI_DEFAULT,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
};
