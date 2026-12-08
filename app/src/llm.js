// Gemini AI Studio streaming client for Cue Windows.

let genAiModulePromise = null;
async function getGoogleGenAI() {
  if (!genAiModulePromise) {
    genAiModulePromise = import('@google/genai');
  }
  const mod = await genAiModulePromise;
  return mod.GoogleGenAI;
}

const CURRENT_GEMINI_DEFAULT = 'gemini-3.5-flash-lite';
const DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const DECISION_MODEL = 'gemini-decision-1';
const DEAD_GEMINI_MODEL_RE = /^gemini-(1\.0|1\.5|2\.0)(?:-|$)/i;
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

function isQuotaError(error) {
  const { status, code, text } = getErrorSignature(error);
  return status === 429 || code === '429' || code === 'RESOURCE_EXHAUSTED' ||
    /quota|rate limit|exceeded your current quota|resource_exhausted|too many requests/i.test(text);
}

function isNotFoundError(error) {
  const { status, code, text } = getErrorSignature(error);
  return status === 404 || code === '404' || /\b404\b|is not found for api version|model not found/i.test(text);
}

function isServiceUnavailableError(error) {
  const { status, code, text } = getErrorSignature(error);
  return status === 503 || code === '503' || code === 'UNAVAILABLE' ||
    /\b503\b|high demand|overloaded|service unavailable|unavailable/i.test(text);
}

function isTransientNetworkError(error) {
  const { code, text } = getErrorSignature(error);
  return code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAI_AGAIN' ||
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

function formatProviderErrorMessage(error, model) {
  const { rawMessage } = getErrorSignature(error);
  if (isQuotaError(error)) {
    const retrySeconds = extractRetryDelaySeconds(rawMessage);
    const waitHint = retrySeconds ? ` Подожди ~${Math.ceil(retrySeconds)} с` : ' Подожди пару секунд';
    return `Исчерпан лимит запросов Gemini (429).${waitHint} и повтори попытку.`;
  }
  if (isServiceUnavailableError(error)) {
    return `Серверы Gemini (${model}) сейчас перегружены (503). Автоповторы не пробились — нажми Ctrl+Enter ещё раз.`;
  }
  if (isNotFoundError(error)) {
    return `Модель Gemini "${model}" недоступна (404). Проверь имя модели в Настройках или оставь ${CURRENT_GEMINI_DEFAULT}.`;
  }
  return rawMessage || 'Неизвестная ошибка Gemini API.';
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
    .slice(-3)
    .map((t) => `${t.channel === 'you' ? 'Я' : 'Собеседник'}: ${t.text}`)
    .join('\n');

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

function createLLM(settings) {
  const keys = (settings && settings.apiKeys) || {};
  let apiKey = (keys.gemini || '').trim();
  if (!apiKey && process.env.GEMINI_API_KEY) {
    apiKey = process.env.GEMINI_API_KEY.trim();
  }

  const tier = settings && settings.smart ? 'smart' : 'fast';
  const geminiModels = (settings && settings.models && settings.models.gemini) || {};
  const envModel = (process.env.GEMINI_MODEL || '').trim();
  let model = (geminiModels[tier] || '').trim() || envModel || CURRENT_GEMINI_DEFAULT;
  if (DEAD_GEMINI_MODEL_RE.test(model)) {
    model = envModel || CURRENT_GEMINI_DEFAULT;
  }

  const configurationError = apiKey ? '' : 'Не задан Gemini API Key. Добавь его в Настройки (Ctrl+,) или .env.';
  const ready = !configurationError && !!model;
  const maxTokens = settings && settings.smart ? 1400 : 700;

  return {
    provider: 'gemini',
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
        const err = new Error(formatProviderErrorMessage(error, model));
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
  extractShortTitle,
  formatProviderErrorMessage,
  isQuotaError,
  isServiceUnavailableError,
  streamGemini,
  CURRENT_GEMINI_DEFAULT,
};
