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
const DEAD_GEMINI_MODEL_RE = /^gemini-(1\.0|1\.5|2\.0)(?:-|$)/i;

function isQuotaError(error) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  const code = error && (error.code || error.error?.code);
  const rawMessage = (error && (error.message || String(error))) || '';
  const text = `${rawMessage} ${status || ''} ${code || ''}`.toLowerCase();
  return status === 429 || code === 429 || code === 'RESOURCE_EXHAUSTED' ||
    /quota|rate limit|exceeded your current quota|resource_exhausted|too many requests/i.test(text);
}

function isNotFoundError(error) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  const code = error && (error.code || error.error?.code);
  const rawMessage = (error && (error.message || String(error))) || '';
  const text = `${rawMessage} ${status || ''} ${code || ''}`.toLowerCase();
  return status === 404 || code === 404 || /\b404\b|is not found for api version|model not found/i.test(text);
}

function extractRetryDelaySeconds(rawMessage) {
  const match = /retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)\s*s/i.exec(String(rawMessage || ''));
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function formatProviderErrorMessage(error, model) {
  const rawMessage = (error && (error.message || String(error))) || '';
  if (isQuotaError(error)) {
    const retrySeconds = extractRetryDelaySeconds(rawMessage);
    const waitHint = retrySeconds ? ` Подожди ~${Math.ceil(retrySeconds)} с` : ' Подожди пару секунд';
    return `Исчерпан лимит запросов Gemini (429).${waitHint} и повтори попытку.`;
  }
  if (isNotFoundError(error)) {
    return `Модель Gemini "${model}" недоступна (404). Проверь имя модели в Настройках или оставь ${CURRENT_GEMINI_DEFAULT}.`;
  }
  return rawMessage || 'Неизвестная ошибка Gemini API.';
}

function stripDataUrl(dataUrl) {
  const m = /^data:(.+?);base64,(.*)$/s.exec(dataUrl || '');
  return m ? { mime: m[1], b64: m[2] } : null;
}

function sanitizeTurns(turns) {
  const valid = new Set(['user', 'assistant']);
  return (turns || []).filter((t) => valid.has(t.role)).map((t) => ({ role: t.role, text: String(t.text || '') }));
}

async function streamGemini({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken, signal }) {
  const GoogleGenAI = await getGoogleGenAI();
  const ai = new GoogleGenAI({ apiKey });
  const contents = turns.map((t, i) => {
    const last = i === turns.length - 1;
    const parts = [{ text: t.text }];
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      if (img) parts.push({ inlineData: { mimeType: img.mime, data: img.b64 } });
    }
    return { role: t.role === 'assistant' ? 'model' : 'user', parts };
  });

  const config = { systemInstruction: system, maxOutputTokens: maxTokens };
  if (signal) config.abortSignal = signal;

  const stream = await ai.models.generateContentStream({ model, contents, config });
  let full = '';
  for await (const chunk of stream) {
    if (signal && signal.aborted) break;
    const t = chunk && chunk.text;
    if (t) {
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
        const err = new Error(formatProviderErrorMessage(error, model));
        if (error && error.code) err.code = error.code;
        throw err;
      }
    },
  };
}

module.exports = { createLLM, formatProviderErrorMessage, isQuotaError, CURRENT_GEMINI_DEFAULT };
