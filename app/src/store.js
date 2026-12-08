// Minimal JSON settings store for Cue Windows (GigaAM v4 CUDA + Gemini 3.5 Flash-Lite).
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const FILE = path.join(app.getPath('userData'), 'cue-data.json');
const MAX_AI_RULES_CHARS = 2000;
const DEFAULT_GEMINI_MODEL = (process.env.GEMINI_MODEL || '').trim() || 'gemini-3.5-flash-lite';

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
    polishPauseMs: 700,
    commitSilenceMs: 3000,
    softMaxUtteranceSec: 16.0,
    maxUtteranceSec: 23.5,
    autoMode: 'off',
    device: 'cuda',
  },
  apiKeys: {
    gemini: '',
  },
  aiRules: '',
  windowX: null,
  windowY: null,
  models: {
    gemini: {
      fast: DEFAULT_GEMINI_MODEL,
      smart: DEFAULT_GEMINI_MODEL,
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

function load() {
  if (data) return data;
  try {
    data = deepMerge(DEFAULTS, JSON.parse(fs.readFileSync(FILE, 'utf8')));
  } catch {
    data = deepMerge(DEFAULTS, {});
  }

  data.provider = 'gemini';
  data.sttProvider = 'gigaam';
  if (!data.localGigaam) data.localGigaam = {};
  if (!['off', 'them', 'both'].includes(data.localGigaam.autoMode)) {
    data.localGigaam.autoMode = 'off';
  }

  const envKey = (process.env.GEMINI_API_KEY || '').trim();
  if (envKey && (!data.apiKeys || !data.apiKeys.gemini)) {
    data.apiKeys = { ...(data.apiKeys || {}), gemini: envKey };
  }
  const envModel = (process.env.GEMINI_MODEL || '').trim();
  if (envModel && data.models && data.models.gemini) {
    if (!data.models.gemini.fast) data.models.gemini.fast = envModel;
    if (!data.models.gemini.smart) data.models.gemini.smart = envModel;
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
  getSettings() {
    return load();
  },
  setSettings(patch) {
    load();
    data = deepMerge(data, patch || {});
    data.provider = 'gemini';
    data.sttProvider = 'gigaam';
    save();
    return data;
  },
};
