// Minimal JSON settings store for Cue Windows (GigaAM v4 CUDA + Gemini / OpenAI-compatible LLM).
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const FILE = path.join(app.getPath('userData'), 'cue-data.json');
const MAX_AI_RULES_CHARS = 2000;
const DEFAULT_GEMINI_MODEL = (process.env.GEMINI_MODEL || '').trim() || 'gemini-3.5-flash-lite';
const DEFAULT_OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || '').trim() || 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = (process.env.OPENAI_MODEL || '').trim() || 'gpt-4o-mini';
const VALID_PROVIDERS = new Set(['gemini', 'openai']);

const DEFAULTS = {
  provider: 'gemini',
  sttProvider: 'gigaam',
  smart: false,
  localGigaam: {
    pythonPath: '',
    model: 'v4_rnnt',
    vad: 'silero-v6.3',
    mode: 'hybrid',
    ctrlEnterFinish: 'offline',
    livePreview: false,
    polishPauseMs: 400,
    commitSilenceMs: 3000,
    softMaxUtteranceSec: 16.0,
    maxUtteranceSec: 23.5,
    autoMode: 'off',
    device: 'cuda',
  },
  apiKeys: {
    gemini: '',
    openai: '',
  },
  openaiBaseUrl: DEFAULT_OPENAI_BASE_URL,
  aiRules: '',
  windowX: null,
  windowY: null,
  windowWidth: null,
  windowHeight: null,
  autoWindowWidth: null,
  autoWindowHeight: null,
  models: {
    gemini: {
      fast: DEFAULT_GEMINI_MODEL,
      smart: DEFAULT_GEMINI_MODEL,
    },
    openai: {
      fast: DEFAULT_OPENAI_MODEL,
      smart: DEFAULT_OPENAI_MODEL,
    },
  },
};

let data = null;

function deepMerge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const k of Object.keys(over || {})) {
    if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k]) && typeof base[k] === 'object' && base[k] !== null) {
      out[k] = deepMerge(base[k], over[k]);
    } else if (k === 'aiRules' && typeof over[k] === 'string') {
      out[k] = over[k].slice(0, MAX_AI_RULES_CHARS);
    } else {
      out[k] = over[k];
    }
  }
  return out;
}

function normalizeProvider(raw) {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_PROVIDERS.has(v) ? v : 'gemini';
}

function load() {
  if (data) return data;
  let hadSavedFile = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    hadSavedFile = true;
    data = deepMerge(DEFAULTS, parsed);
  } catch {
    data = deepMerge(DEFAULTS, {});
  }

  const envProvider = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
  if (!hadSavedFile && VALID_PROVIDERS.has(envProvider)) {
    data.provider = envProvider;
  } else {
    data.provider = normalizeProvider(data.provider);
  }
  data.sttProvider = 'gigaam';
  if (!data.localGigaam) data.localGigaam = {};
  if (!Number.isFinite(Number(data.localGigaam.polishPauseMs)) || Number(data.localGigaam.polishPauseMs) >= 700) {
    data.localGigaam.polishPauseMs = 400;
  }
  if (!['off', 'them', 'both'].includes(data.localGigaam.autoMode)) {
    data.localGigaam.autoMode = 'off';
  }
  if (!data.apiKeys) data.apiKeys = { gemini: '', openai: '' };
  if (!data.models) data.models = deepMerge(DEFAULTS.models, {});
  if (!data.models.gemini) data.models.gemini = { fast: DEFAULT_GEMINI_MODEL, smart: DEFAULT_GEMINI_MODEL };
  if (!data.models.openai) data.models.openai = { fast: DEFAULT_OPENAI_MODEL, smart: DEFAULT_OPENAI_MODEL };

  const envGeminiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (envGeminiKey && !data.apiKeys.gemini) {
    data.apiKeys.gemini = envGeminiKey;
  }
  const envGeminiModel = (process.env.GEMINI_MODEL || '').trim();
  if (envGeminiModel) {
    if (!data.models.gemini.fast) data.models.gemini.fast = envGeminiModel;
    if (!data.models.gemini.smart) data.models.gemini.smart = envGeminiModel;
  }

  const envOpenAiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (envOpenAiKey && !data.apiKeys.openai) {
    data.apiKeys.openai = envOpenAiKey;
  }
  const envOpenAiBaseUrl = (process.env.OPENAI_BASE_URL || '').trim();
  if (!data.openaiBaseUrl || !String(data.openaiBaseUrl).trim()) {
    data.openaiBaseUrl = envOpenAiBaseUrl || DEFAULT_OPENAI_BASE_URL;
  } else {
    data.openaiBaseUrl = String(data.openaiBaseUrl).trim();
  }
  const envOpenAiModel = (process.env.OPENAI_MODEL || '').trim();
  if (envOpenAiModel) {
    if (!data.models.openai.fast) data.models.openai.fast = envOpenAiModel;
    if (!data.models.openai.smart) data.models.openai.smart = envOpenAiModel;
  }

  return data;
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
  } catch (_) {}
}

module.exports = {
  MAX_AI_RULES_CHARS,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  getSettings() {
    return load();
  },
  setSettings(patch) {
    load();
    data = deepMerge(data, patch || {});
    data.provider = normalizeProvider(data.provider);
    data.sttProvider = 'gigaam';
    if (typeof data.openaiBaseUrl === 'string') {
      data.openaiBaseUrl = data.openaiBaseUrl.trim() || DEFAULT_OPENAI_BASE_URL;
    } else {
      data.openaiBaseUrl = DEFAULT_OPENAI_BASE_URL;
    }
    save();
    return data;
  },
};
