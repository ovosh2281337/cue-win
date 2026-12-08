const { app, BrowserWindow, ipcMain, globalShortcut, screen, session, desktopCapturer, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./src/store');
const { captureScreenshot } = require('./src/screen');
const { createLLM, extractShortTitle } = require('./src/llm');
const { MODES } = require('./src/prompts');
const { loadCheatsheet, getCheatsheetState, setLiveCheatsheet } = require('./src/cheatsheet');
const { GigaamTranscriber } = require('./src/gigaam-transcriber');

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

function getWindowsBuild() {
  if (!isWindows) return 0;
  const parts = os.release().split('.').map(Number);
  return parts[2] || 0;
}
const WIN_BUILD = getWindowsBuild();
const WIN_SUPPORTS_CONTENT_PROTECTION = !isWindows || WIN_BUILD >= 19041;

let win = null;
let dragOrigin = null;
let resizeOrigin = null;
const shortcutState = { assist: false, leetcode: false, listening: false, hide: false, quit: false };

// -------- runtime / capture state --------
const state = { capturing: false, busy: false };
const transcript = []; // { channel, text, ts } — capped at MAX_TRANSCRIPT_TURNS
const MAX_TRANSCRIPT_TURNS = 200;
const recentAudioHistory = [];
const MAX_RECENT_AUDIO_TURNS = 12; // 6 question/answer pairs in session memory
const MAX_REQUEST_LOG_ENTRIES = 10;
const recentOutgoingRequests = [];

function recordOutgoingRequest(entry) {
  try {
    recentOutgoingRequests.push({ ts: new Date().toISOString(), ...entry });
    while (recentOutgoingRequests.length > MAX_REQUEST_LOG_ENTRIES) {
      recentOutgoingRequests.shift();
    }
    const logPath = path.join(app.getPath('userData'), 'last-llm-requests.json');
    void fs.promises.writeFile(logPath, JSON.stringify(recentOutgoingRequests, null, 2)).catch(() => {});
  } catch (_) {}
}

const audioFlushWaiters = new Map();
let audioFlushId = 0;
const STREAM_INACTIVITY_MS = 25000;
const HEDGE_TIMEOUT_MS = 3000;

let gigaamTranscriber = null;
let desiredCaptureState = false;
let captureTransition = Promise.resolve(false);
let autoCaptureTriggered = false;
let nextCardSeq = 1;
let nextTurnSeq = 1;
let lastAutoCardId = null;
let autoTurnChain = Promise.resolve();
const cardContexts = new Map();
const MAX_CARD_CONTEXTS = 16;
const AUTO_FOLLOWUP_WINDOW_MS = 180000;

function trimCardContexts() {
  while (cardContexts.size > MAX_CARD_CONTEXTS) {
    const oldestKey = cardContexts.keys().next().value;
    if (!oldestKey) break;
    cardContexts.delete(oldestKey);
  }
}

function send(ch, data) {
  if (win && !win.isDestroyed()) win.webContents.send(ch, data);
}

function pushTranscript(turn) {
  transcript.push(turn);
  if (transcript.length > MAX_TRANSCRIPT_TURNS) {
    transcript.splice(0, transcript.length - MAX_TRANSCRIPT_TURNS);
  }
}

function publishTranscript(channel, text, silent = false) {
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!clean) return;
  const turn = { channel, text: clean, ts: Date.now() };
  pushTranscript(turn);
  if (!silent) send('transcript', turn);
}

// -------- Python / GigaAM CUDA --------
function resolvePythonPath(settings) {
  const envPy = (process.env.CUE_PYTHON || '').trim();
  if (envPy) {
    try { if (fs.existsSync(envPy)) return envPy; } catch (_) {}
  }

  const custom = (settings && settings.localGigaam && typeof settings.localGigaam.pythonPath === 'string')
    ? settings.localGigaam.pythonPath.trim()
    : '';

  if (isWindows) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const winCandidates = [
      path.resolve(__dirname, '..', '.venv', 'Scripts', 'python.exe'),
      path.join(__dirname, '.venv', 'Scripts', 'python.exe'),
      custom,
      path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
      path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
      path.join(localAppData, 'Programs', 'Python', 'Python310', 'python.exe'),
      path.join(programFiles, 'Python312', 'python.exe'),
      path.join(programFiles, 'Python311', 'python.exe'),
    ].filter(Boolean);
    for (const cand of winCandidates) {
      try { if (fs.existsSync(cand)) return cand; } catch (_) {}
    }
    return 'python.exe';
  }

  const unixCandidates = [
    path.resolve(__dirname, '..', '.venv', 'bin', 'python'),
    path.join(__dirname, '.venv', 'bin', 'python'),
    custom,
    'python3',
  ].filter(Boolean);
  for (const cand of unixCandidates) {
    try { if (fs.existsSync(cand)) return cand; } catch (_) {}
  }
  return 'python3';
}

async function startLocalGigaam(settings) {
  const pyPath = resolvePythonPath(settings);
  const transcriber = new GigaamTranscriber({
    pythonPath: pyPath,
    config: settings.localGigaam || {},
    onStatus: (status) => send('stt:status', { provider: 'gigaam', ...status }),
    onMetrics: (metrics) => send('stt:metrics', metrics),
    onVad: ({ channel, speaking }) => send('vad:state', { channel, speaking }),
    onInterim: ({ channel, text, final }) => send('stt:interim', { channel, text, final: !!final }),
    onCommitted: ({ channel, text }) => publishTranscript(channel, text, false),
    onAutoTurn: (ev) => {
      autoTurnChain = autoTurnChain
        .catch(() => {})
        .then(() => handleAutoTurn(ev))
        .catch((err) => console.log('[auto] error', err && err.message));
    },
    onError: (error) => {
      send('stt:status', { provider: 'gigaam', status: 'error' });
      send('status', { message: `Ошибка GigaAM v4 CUDA: ${error.message}` });
    },
  });
  gigaamTranscriber = transcriber;
  try {
    await transcriber.start();
  } catch (error) {
    if (gigaamTranscriber === transcriber) gigaamTranscriber = null;
    await transcriber.forceStop();
    throw error;
  }
}

const WINDOW_WIDTH_NORMAL = 780;
const WINDOW_WIDTH_AUTO_SPLIT = 1020;
const WINDOW_HEIGHT_DEFAULT = 680;
const MIN_WINDOW_WIDTH_NORMAL = 540;
const MIN_WINDOW_WIDTH_AUTO_SPLIT = 720;
const MIN_WINDOW_HEIGHT = 420;
const VALID_RESIZE_EDGES = new Set(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']);

function isAutoSplitEnabled(settingsOrMode) {
  const mode = typeof settingsOrMode === 'string'
    ? settingsOrMode
    : ((settingsOrMode && settingsOrMode.localGigaam && settingsOrMode.localGigaam.autoMode) || 'off');
  return mode === 'them' || mode === 'both';
}

function resolveWindowSizeForMode(settings, workArea, split) {
  const maxW = Math.max(MIN_WINDOW_WIDTH_NORMAL, workArea.width - 24);
  const maxH = Math.max(MIN_WINDOW_HEIGHT, workArea.height - 24);
  const minW = Math.min(split ? MIN_WINDOW_WIDTH_AUTO_SPLIT : MIN_WINDOW_WIDTH_NORMAL, maxW);
  const defW = split ? WINDOW_WIDTH_AUTO_SPLIT : WINDOW_WIDTH_NORMAL;
  const savedW = Number(split ? settings?.autoWindowWidth : settings?.windowWidth);
  const savedH = Number(split ? settings?.autoWindowHeight : settings?.windowHeight);
  const targetW = Number.isFinite(savedW) && savedW > 0
    ? Math.max(minW, Math.min(Math.round(savedW), maxW))
    : Math.min(defW, maxW);
  const targetH = Number.isFinite(savedH) && savedH > 0
    ? Math.max(MIN_WINDOW_HEIGHT, Math.min(Math.round(savedH), maxH))
    : Math.min(WINDOW_HEIGHT_DEFAULT, maxH);
  return { width: targetW, height: targetH, minW, maxW, minH: Math.min(MIN_WINDOW_HEIGHT, maxH), maxH };
}

function setWinBoundsSafely(bounds, keepResizable = false) {
  if (!win || win.isDestroyed()) return;
  try {
    win.setResizable(true);
    win.setBounds(bounds, false);
    if (!keepResizable) win.setResizable(false);
  } catch (err) {
    console.log('[cue] window resize error:', err && err.message);
  }
  if (!process.env.CUE_NO_PROTECT && WIN_SUPPORTS_CONTENT_PROTECTION) {
    win.setContentProtection(true);
  }
}

function applyWindowLayoutForAutoMode(autoMode) {
  if (!win || win.isDestroyed()) return;
  const split = isAutoSplitEnabled(autoMode);
  const b = win.getBounds();
  const display = screen.getDisplayMatching(b);
  const workArea = (display && display.workArea) || screen.getPrimaryDisplay().workArea;
  const { width: targetW, height: targetH } = resolveWindowSizeForMode(store.getSettings(), workArea, split);
  if (b.width === targetW && b.height === targetH) return;

  const centerX = b.x + b.width / 2;
  let nextX = Math.round(centerX - targetW / 2);
  nextX = Math.max(workArea.x + 12, Math.min(nextX, workArea.x + workArea.width - targetW - 12));
  const nextY = Math.max(workArea.y, Math.min(b.y, workArea.y + workArea.height - 40));

  setWinBoundsSafely({ x: nextX, y: nextY, width: targetW, height: targetH }, false);
}

// -------- window --------
function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const savedSettings = store.getSettings();
  const split = isAutoSplitEnabled(savedSettings);
  const { width: W, height: H } = resolveWindowSizeForMode(savedSettings, workArea, split);

  let startX = Math.round(workArea.x + (workArea.width - W) / 2);
  let startY = workArea.y + 6;

  if (savedSettings.windowX !== null && savedSettings.windowY !== null) {
    startX = Math.max(workArea.x - W + 100, Math.min(savedSettings.windowX, workArea.x + workArea.width - 100));
    startY = Math.max(workArea.y, Math.min(savedSettings.windowY, workArea.y + workArea.height - 40));
  }

  const windowTitle = isWindows ? 'Microsoft Edge Update' : 'cue';
  const winOptions = {
    width: W,
    height: H,
    x: startX,
    y: startY,
    title: windowTitle,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    thickFrame: false,
    roundedCorners: false,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  };

  if (isWindows) {
    winOptions.type = 'toolbar';
  }

  win = new BrowserWindow(winOptions);

  const shouldProtect = !process.env.CUE_NO_PROTECT;
  if (shouldProtect && WIN_SUPPORTS_CONTENT_PROTECTION) {
    win.setContentProtection(true);
  }
  win.setAlwaysOnTop(true, 'screen-saver', 1);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  win.setTitle(windowTitle);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  let moveSaveTimer = null;
  win.on('moved', () => {
    clearTimeout(moveSaveTimer);
    moveSaveTimer = setTimeout(() => {
      if (win && !win.isDestroyed()) {
        const [x, y] = win.getPosition();
        store.setSettings({ windowX: x, windowY: y });
      }
    }, 500);
  });

  if (shouldProtect && WIN_SUPPORTS_CONTENT_PROTECTION) {
    win.on('show', () => {
      if (win && !win.isDestroyed()) win.setContentProtection(true);
    });
  }

  win.webContents.on('did-finish-load', () => {
    win.showInactive();
    if (shouldProtect && WIN_SUPPORTS_CONTENT_PROTECTION) {
      // Windows clears display affinity when a show:false window transitions to shown
      win.setContentProtection(true);
    }
    if (isWindows && shouldProtect && !WIN_SUPPORTS_CONTENT_PROTECTION) {
      send('status', {
        message: `Внимание: Windows build ${WIN_BUILD} < 19041 не поддерживает WDA_EXCLUDEFROMCAPTURE — окно может быть видно на демке экрана.`,
      });
    }
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    console.log('[cue] renderer gone', JSON.stringify(d));
  });
}

// -------- audio routing --------
function routeAudio(channel, pcmBuffer) {
  if (!gigaamTranscriber) return;
  gigaamTranscriber.push(channel, Buffer.from(pcmBuffer));
}

async function setCapturing(active) {
  if (active === state.capturing) return state.capturing;

  if (active) {
    const settings = store.getSettings();
    try {
      await startLocalGigaam(settings);
      state.capturing = true;
      console.log('[cue] capture started (GigaAM v4 CUDA)');
      send('capture:state', { active: true, streaming: false, mode: 'local' });
      return true;
    } catch (error) {
      state.capturing = false;
      desiredCaptureState = false;
      send('stt:status', { provider: 'gigaam', status: 'error' });
      send('status', { message: `Не удалось запустить GigaAM CUDA: ${error.message}` });
      send('capture:state', { active: false, streaming: false, mode: 'local' });
      return false;
    }
  }

  state.capturing = false;
  const stopping = gigaamTranscriber;
  gigaamTranscriber = null;
  send('capture:state', { active: false, streaming: false, mode: 'off' });
  if (stopping) {
    send('stt:status', { provider: 'gigaam', status: 'stopping' });
    try {
      await stopping.stop();
    } catch (error) {
      console.log('[gigaam] stop error', error && error.message);
    }
  }
  return false;
}

function flushSystemAudio() {
  const id = ++audioFlushId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      audioFlushWaiters.delete(id);
      reject(new Error('Не удалось получить конец аудиофрагмента. Повтори Ctrl+Enter.'));
    }, 1500);
    audioFlushWaiters.set(id, () => { clearTimeout(timer); resolve(); });
    send('audio:flush', { id });
  });
}

// -------- shared screen + audio context helpers --------
async function collectRecentGigaamAudio(tTrigger = Date.now()) {
  await flushSystemAudio();
  const result = await gigaamTranscriber.recognizeRecent();
  const teacherText = result.text.trim();
  const yourText = (result.yourText || '').trim();
  const newlyYou = (result.newlyYou || '').trim();
  const newlyThem = (result.newlyThem || '').trim();
  if (newlyYou) publishTranscript('you', newlyYou, false);
  if (newlyThem) publishTranscript('them', newlyThem, false);
  const totalMs = Date.now() - tTrigger;
  const serverMs = result.timings?.totalRequestMs ?? 0;
  const gigaamTimings = { totalMs, serverMs };
  if (!teacherText && !yourText) {
    return { hasSpeech: false, userText: '', gigaamTimings };
  }
  const hints = Array.isArray(result.rawHints) && result.rawHints.length
    ? `\n\nАкустические варианты английских терминов: ${result.rawHints.join(', ')}`
    : '';
  const userText = 'Я (микрофон):\n' + (yourText || '(тишина)') + '\n\nСобеседник (наушники):\n' + (teacherText || '(тишина)') + hints;
  return { hasSpeech: true, userText, gigaamTimings };
}

async function captureScreenSafe(mode) {
  try {
    const img = await captureScreenshot();
    if (!img) throw new Error('Экран недоступен.');
    return img;
  } catch (e) {
    console.log('[cue] screen capture failed:', mode, e && e.message);
    send('status', { message: 'Не удалось сделать скриншот экрана. Проверь права захвата экрана в Windows.' });
    return null;
  }
}

// -------- per-card LLM streaming + Auto-Mode Decisions pipeline --------
function formatStatusSummary(prefix, { ttftMs, modelName, attemptId, fallbackTotalMs }) {
  const modelTag = modelName ? ` (${modelName})` : '';
  const retryTag = attemptId === 2 ? ' (попытка #2)' : '';
  const totalSuffix = Number.isFinite(fallbackTotalMs) ? ` (всего ${fallbackTotalMs} мс)` : '';
  const llmPart = `LLM${modelTag} 1-й токен: ${ttftMs} мс${retryTag}${totalSuffix}`;
  return prefix ? `${prefix} · ${llmPart}` : llmPart;
}

async function streamQuestionCard({
  cardId,
  title,
  mode,
  built,
  userBubble,
  imageDataUrl = null,
  settings,
  llm,
  statusPrefix = '',
  small = false,
  source = null,
  isAuto = false,
  isFollowup = false,
  focusPolicy = 'focus',
  useConversationHistory = false,
  lastRawUserText = '',
  historyUserText = '',
}) {
  let cardCtx = cardContexts.get(cardId);
  if (!cardCtx) {
    cardCtx = {
      cardId,
      title: title || 'Вопрос',
      lastUserText: lastRawUserText,
      lastAssistantText: '',
      turns: [],
      updatedAt: Date.now(),
    };
    cardContexts.set(cardId, cardCtx);
    trimCardContexts();
  } else {
    cardCtx.updatedAt = Date.now();
    if (lastRawUserText) cardCtx.lastUserText = lastRawUserText;
  }

  const turnId = `t-${nextTurnSeq++}`;
  send('llm:start', {
    cardId,
    turnId,
    title: cardCtx.title,
    userBubble,
    small: !!small,
    source,
    isAuto: !!isAuto,
    isFollowup: !!isFollowup,
    focusPolicy,
  });

  if (!llm.ready) {
    send('llm:error', {
      cardId,
      turnId,
      message: llm.configurationError || 'Добавь API Key в Настройках (Ctrl+,).',
    });
    return;
  }

  const def = MODES[mode] || MODES.ask;
  const system = def.buildSystem(settings.aiRules || '');

  let watchdog = null;
  let rearm = () => {};
  const stalled = new Promise((_res, reject) => {
    rearm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => reject(new Error('Модель не отвечает (таймаут). Повтори запрос.')), STREAM_INACTIVITY_MS);
    };
    rearm();
  });

  let streamSettled = false;
  let answer;
  let winner = null;
  let hedgeTimer = null;
  let attempt2Started = false;
  let completedAttempts = 0;
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const acFallback = new AbortController();
  const baseTurns = isFollowup && cardCtx.turns.length
    ? cardCtx.turns
    : (useConversationHistory ? recentAudioHistory : []);
  const turnsList = [...baseTurns, { role: 'user', text: built }];
  recordOutgoingRequest({
    kind: 'stream',
    provider: llm.provider,
    model: llm.model,
    mode,
    cardId,
    isAuto: !!isAuto,
    isFollowup: !!isFollowup,
    hasImage: !!imageDataUrl,
    transcriptTurns: transcript.length,
    turns: turnsList.map((t) => ({ role: t.role, text: String(t.text || '').slice(0, 6000) })),
  });
  const tLlmStart = Date.now();
  let firstTokenRecorded = false;

  const hedgedStream = new Promise((resolve, reject) => {
    const startAttempt = (attemptId, controller) => {
      llm.stream({
        system,
        turns: turnsList,
        imageDataUrl,
        signal: controller.signal,
        onRetry: ({ nextAttempt, maxAttempts }) => {
          if (!streamSettled && (winner === null || winner === attemptId)) {
            send('status', { message: `${llm.providerLabel || 'LLM'} 503 — автоповтор ${nextAttempt}/${maxAttempts}…` });
          }
        },
        onToken: (t) => {
          if (streamSettled) return;
          if (winner === null) {
            winner = attemptId;
            clearTimeout(hedgeTimer);
            const otherAc = attemptId === 1 ? ac2 : ac1;
            try { otherAc.abort(); } catch (_) {}
          }
          if (winner === attemptId) {
            if (!firstTokenRecorded && t) {
              firstTokenRecorded = true;
              const ttftMs = Date.now() - tLlmStart;
              console.log(`[llm] card=${cardId} TTFT=${ttftMs}ms model=${llm.model} attempt=${attemptId}`);
              send('status', { message: formatStatusSummary(statusPrefix, { ttftMs, attemptId }) });
            }
            rearm();
            send('llm:token', { cardId, turnId, text: t });
          }
        },
      }).then((resultText) => {
        if (winner === null) {
          winner = attemptId;
          clearTimeout(hedgeTimer);
          const otherAc = attemptId === 1 ? ac2 : ac1;
          try { otherAc.abort(); } catch (_) {}
        }
        if (winner === attemptId) resolve(resultText);
      }).catch((err) => {
        completedAttempts++;
        if (winner !== null && winner !== attemptId) return;
        if (attempt2Started && completedAttempts < 2 && winner === null) return;
        if (winner === null || winner === attemptId) reject(err);
      });
    };

    startAttempt(1, ac1);
    hedgeTimer = setTimeout(() => {
      if (winner === null && !streamSettled) {
        attempt2Started = true;
        console.log(`[llm] No response within 3s (card=${cardId}), sending hedge attempt #2...`);
        startAttempt(2, ac2);
      }
    }, HEDGE_TIMEOUT_MS);
  });

  try {
    try {
      answer = await Promise.race([hedgedStream, stalled]);
    } catch (err) {
      if (!settings.smart && err && err.code === 'EMPTY_RESPONSE' && winner === null) {
        const fallbackLlm = createLLM({ ...settings, smart: true });
        if (fallbackLlm.ready && fallbackLlm.model !== llm.model) {
          clearTimeout(hedgeTimer);
          try { ac1.abort(); } catch (_) {}
          try { ac2.abort(); } catch (_) {}
          send('status', { message: `Пустой ответ от ${llm.model} — пробую ${fallbackLlm.model}…` });
          const tFallbackStart = Date.now();
          rearm();
          answer = await Promise.race([
            fallbackLlm.stream({
              system,
              turns: turnsList,
              imageDataUrl,
              signal: acFallback.signal,
              onToken: (t) => {
                if (streamSettled) return;
                if (!firstTokenRecorded && t) {
                  firstTokenRecorded = true;
                  const ttftMs = Date.now() - tFallbackStart;
                  const fallbackTotalMs = Date.now() - tLlmStart;
                  send('status', {
                    message: formatStatusSummary(statusPrefix, { ttftMs, modelName: fallbackLlm.model, fallbackTotalMs }),
                  });
                }
                rearm();
                send('llm:token', { cardId, turnId, text: t });
              },
            }),
            stalled,
          ]);
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    if (answer) {
      const storedUserText = (historyUserText && String(historyUserText).trim()) || built;
      cardCtx.updatedAt = Date.now();
      cardCtx.lastAssistantText = String(answer).trim().slice(-280);
      cardCtx.turns.push({ role: 'user', text: storedUserText }, { role: 'assistant', text: answer });
      if (cardCtx.turns.length > MAX_RECENT_AUDIO_TURNS) {
        cardCtx.turns.splice(0, cardCtx.turns.length - MAX_RECENT_AUDIO_TURNS);
      }
      if (useConversationHistory) {
        recentAudioHistory.push({ role: 'user', text: storedUserText }, { role: 'assistant', text: answer });
        if (recentAudioHistory.length > MAX_RECENT_AUDIO_TURNS) {
          recentAudioHistory.splice(0, recentAudioHistory.length - MAX_RECENT_AUDIO_TURNS);
        }
      }
    }
    send('llm:done', { cardId, turnId });
  } catch (e) {
    send('llm:error', { cardId, turnId, message: e && e.message ? e.message : String(e) });
  } finally {
    streamSettled = true;
    clearTimeout(watchdog);
    clearTimeout(hedgeTimer);
    try { ac1.abort(); } catch (_) {}
    try { ac2.abort(); } catch (_) {}
    try { acFallback.abort(); } catch (_) {}
  }
}

async function handleAutoTurn(ev) {
  const text = (ev && ev.text ? String(ev.text) : '').trim();
  if (!text) return;

  const settings = store.getSettings();
  const autoMode = (settings.localGigaam && settings.localGigaam.autoMode) || 'off';
  if (autoMode === 'off') return;
  if (autoMode === 'them' && ev.channel !== 'them') return;

  const llm = createLLM(settings);
  if (!llm.ready) {
    send('status', { message: `Авто-режим: ${llm.configurationError || 'укажи API Key в Настройках (Ctrl+,).'}` });
    return;
  }

  const recentAutoCtx = lastAutoCardId ? cardContexts.get(lastAutoCardId) : null;
  const hasFreshTopic = !!(
    recentAutoCtx && (Date.now() - recentAutoCtx.updatedAt) <= AUTO_FOLLOWUP_WINDOW_MS
  );
  const topicParts = [];
  if (hasFreshTopic) {
    topicParts.push(`Тема: ${recentAutoCtx.title}`);
    if (recentAutoCtx.lastUserText) topicParts.push(`Вопрос/реплика: ${recentAutoCtx.lastUserText.slice(-240)}`);
    if (recentAutoCtx.lastAssistantText) topicParts.push(`Подсказка: ${recentAutoCtx.lastAssistantText}`);
  }
  const activeTopic = topicParts.join(' | ');

  const stProbPct = Math.round((ev.smartTurnProb || 0) * 100);
  send('status', { message: `Smart Turn (${ev.smartTurnMs || 0} мс, ${stProbPct}%) · Decisions…` });

  recordOutgoingRequest({
    kind: 'decide',
    provider: llm.provider,
    model: llm.model,
    channel: ev.channel || 'them',
    utterance: text,
    recentTurns: transcript.slice(-8),
    activeTopic,
  });

  let decision;
  try {
    decision = await llm.decide({
      channel: ev.channel || 'them',
      utterance: text,
      recentTurns: transcript.slice(-8),
      activeTopic,
    });
  } catch (err) {
    console.log('[auto] Decisions error:', err && err.message);
    send('status', { message: `Decisions ошибка: ${err && err.message ? err.message : err}` });
    return;
  }

  if (!decision.needsAnswer) {
    console.log(`[auto] skip (${decision.ms}ms): "${text.slice(0, 60)}" scores=${JSON.stringify(decision.scores)}`);
    if (!decision.skipped) {
      send('status', { message: `Decisions (${decision.ms} мс): не вопрос · пропуск` });
    }
    return;
  }

  let imageDataUrl = null;
  if (decision.needsScreen) {
    imageDataUrl = await captureScreenSafe('auto');
  }

  const isFollowup = !!(decision.isFollowup && hasFreshTopic);
  const cardId = isFollowup ? recentAutoCtx.cardId : `q-${nextCardSeq++}`;
  const title = isFollowup ? recentAutoCtx.title : extractShortTitle(text, 'Авто-вопрос');
  const focusPolicy = isFollowup ? 'keep' : 'keep-if-reading';

  const hints = Array.isArray(ev.rawHints) && ev.rawHints.length
    ? `\n\nАкустические варианты английских терминов: ${ev.rawHints.join(', ')}`
    : '';
  const otherText = (ev && ev.otherText ? String(ev.otherText) : '').trim();
  const channelHeader = ev.channel === 'you' ? 'Я (микрофон)' : 'Собеседник (наушники)';
  const yourPart = ev.channel === 'you' ? text : (otherText || '(тишина)');
  const themPart = ev.channel === 'them' ? text : (otherText || '(тишина)');
  const userText = `Я (микрофон):\n${yourPart}\n\nСобеседник (наушники):\n${themPart}${hints}`;

  const mode = imageDataUrl ? 'leetcode' : 'recentAudio';
  const def = MODES[mode];
  const built = def.build({ transcript, userText });
  const bothPresent = yourPart !== '(тишина)' && themPart !== '(тишина)';
  const userBubble = bothPresent
    ? `${imageDataUrl ? 'Авто (экран + звук):\n' : ''}Я:\n${yourPart}\n\nСобеседник:\n${themPart}`
    : `${imageDataUrl ? 'Авто (экран + звук · ' + channelHeader + ')' : channelHeader}:\n${text}`;
  const statusPrefix = `Smart Turn ${ev.smartTurnMs || 0} мс · GigaAM ${ev.asrMs || 0} мс · Decisions ${decision.ms} мс`;

  send('status', { message: `${statusPrefix} · жду ${llm.providerLabel || 'LLM'}…` });
  lastAutoCardId = cardId;

  void streamQuestionCard({
    cardId,
    title,
    mode,
    built,
    userBubble,
    imageDataUrl,
    settings,
    llm,
    statusPrefix,
    small: false,
    source: 'auto-turn',
    isAuto: true,
    isFollowup,
    focusPolicy,
    useConversationHistory: true,
    lastRawUserText: text,
    historyUserText: userText,
  });
}

async function runFeature(mode, userText, options = {}) {
  const isManualAudio = mode === 'recentAudio' || mode === 'leetcode';
  if (isManualAudio && state.busy) return;
  const def = MODES[mode];
  if (!def) return;
  if (isManualAudio) state.busy = true;

  try {
    const settings = store.getSettings();
    const useConversationHistory = ['recentAudio', 'ask', 'leetcode'].includes(mode);
    const llm = createLLM(settings);
    let gigaamTimings = null;
    let imageDataUrl = null;
    let shortSourceText = userText || '';

    if (mode === 'recentAudio') {
      const tTrigger = Date.now();
      if (!state.capturing || !gigaamTranscriber?.ready) {
        send('status', { message: 'Сначала включи запись (Ctrl+Shift+L или кнопка Запись) и дождись готовности. Затем нажми Ctrl+Enter.' });
        send('llm:done', {});
        return;
      }
      send('status', { message: 'Собираю готовый контекст GigaAM v4 CUDA…' });
      const audioRes = await collectRecentGigaamAudio(tTrigger);
      if (!audioRes.hasSpeech) {
        send('status', { message: 'В выбранных срезах VAD речь не найдена. Запрос модели не отправлен.' });
        send('llm:done', {});
        return;
      }
      userText = audioRes.userText;
      shortSourceText = audioRes.userText;
      gigaamTimings = audioRes.gigaamTimings;
      send('status', { message: `GigaAM v4 CUDA: ${gigaamTimings.totalMs} мс (сервер ${gigaamTimings.serverMs} мс) · жду LLM…` });
    } else if (mode === 'leetcode') {
      const tTrigger = Date.now();
      const canUseGigaam = !!(state.capturing && gigaamTranscriber?.ready);
      send('status', { message: canUseGigaam ? 'Снимаю экран и собираю речь GigaAM v4 CUDA…' : 'Снимаю экран…' });
      const screenPromise = captureScreenSafe(mode);
      const audioPromise = canUseGigaam
        ? collectRecentGigaamAudio(tTrigger).catch((err) => {
            console.log('[gigaam] screen+audio skipped:', err && err.message);
            return null;
          })
        : Promise.resolve(null);
      const [capturedImg, audioRes] = await Promise.all([screenPromise, audioPromise]);
      imageDataUrl = capturedImg;
      if (audioRes && audioRes.hasSpeech) {
        userText = audioRes.userText;
        shortSourceText = audioRes.userText;
        gigaamTimings = audioRes.gigaamTimings;
        send('status', { message: `Экран + GigaAM v4 CUDA: ${gigaamTimings.totalMs} мс (сервер ${gigaamTimings.serverMs} мс) · жду LLM…` });
      }
    }

    const userBubble = def.userBubble !== null
      ? def.userBubble
      : mode === 'leetcode'
        ? (userText ? 'С экрана + звук:\n' + userText : 'С экрана')
        : (userText || null);

    const requestedCardId = options && typeof options.cardId === 'string' && options.cardId.trim()
      ? options.cardId.trim()
      : null;
    const isFollowup = !!(mode === 'ask' && requestedCardId && cardContexts.has(requestedCardId));
    const cardId = isFollowup ? requestedCardId : `q-${nextCardSeq++}`;

    let title = 'Ответ';
    if (mode === 'recap') title = 'Разбор звонка';
    else if (mode === 'leetcode') title = extractShortTitle(shortSourceText.replace(/Я \(микрофон\):|Собеседник \(наушники\):|\(тишина\)/g, ''), 'С экрана');
    else title = extractShortTitle(shortSourceText.replace(/Я \(микрофон\):|Собеседник \(наушники\):|\(тишина\)/g, ''), 'По звуку');

    const built = def.build({ transcript, userText: userText || '' });
    const statusPrefix = gigaamTimings
      ? `GigaAM v4 CUDA: ${gigaamTimings.totalMs} мс (сервер ${gigaamTimings.serverMs} мс)`
      : '';

    if (isManualAudio) state.busy = false;
    if (mode !== 'recap') lastAutoCardId = cardId;
    await streamQuestionCard({
      cardId,
      title,
      mode,
      built,
      userBubble,
      imageDataUrl,
      settings,
      llm,
      statusPrefix,
      small: !!def.small,
      source: mode === 'recentAudio' ? 'recent-audio' : null,
      isAuto: false,
      isFollowup,
      focusPolicy: 'focus',
      useConversationHistory,
      lastRawUserText: shortSourceText,
      historyUserText: userText || built,
    });
  } catch (e) {
    send('llm:error', { message: e && e.message ? e.message : String(e) });
  } finally {
    if (isManualAudio) state.busy = false;
  }
}

// -------- IPC --------
ipcMain.handle('settings:get', () => store.getSettings());
ipcMain.handle('settings:set', (_e, patch) => {
  const next = store.setSettings(patch);
  const autoMode = (next.localGigaam && next.localGigaam.autoMode) || 'off';
  applyWindowLayoutForAutoMode(autoMode);
  if (gigaamTranscriber) gigaamTranscriber.setConfig({ autoMode });
  send('auto:mode', { autoMode });
  return next;
});
ipcMain.handle('auto:set-mode', (_e, rawMode) => {
  const mode = ['off', 'them', 'both'].includes(rawMode) ? rawMode : 'off';
  const next = store.setSettings({ localGigaam: { autoMode: mode } });
  const applied = (next.localGigaam && next.localGigaam.autoMode) || mode;
  applyWindowLayoutForAutoMode(applied);
  if (gigaamTranscriber) gigaamTranscriber.setConfig({ autoMode: applied });
  send('auto:mode', { autoMode: applied });
  return { autoMode: applied };
});

ipcMain.handle('capture:toggle', () => {
  const targetState = !desiredCaptureState;
  desiredCaptureState = targetState;
  if (!targetState && !state.capturing && gigaamTranscriber) {
    gigaamTranscriber.forceStop().catch(() => {});
  }
  captureTransition = captureTransition
    .catch(() => state.capturing)
    .then(() => setCapturing(targetState));
  return captureTransition;
});

ipcMain.handle('capture:start', () => {
  if (desiredCaptureState && state.capturing) return true;
  desiredCaptureState = true;
  captureTransition = captureTransition
    .catch(() => state.capturing)
    .then(() => setCapturing(true));
  return captureTransition;
});

ipcMain.on('app:auto-capture-ready', () => {
  if (autoCaptureTriggered) return;
  autoCaptureTriggered = true;
  if (win && !win.isDestroyed()) {
    win.webContents.executeJavaScript('window.__cueAutoStartCapture && window.__cueAutoStartCapture()', true).catch(() => {});
  }
});

ipcMain.handle('capture:state', () => ({ active: state.capturing, contextPairs: recentAudioHistory.length / 2 }));

ipcMain.handle('platform:info', () => {
  const cs = loadCheatsheet();
  return {
    platform: process.platform,
    winBuild: WIN_BUILD,
    winSupportsContentProtection: WIN_SUPPORTS_CONTENT_PROTECTION,
    cheatsheet: cs ? { profile: cs.profile, title: cs.title, filePath: cs.filePath } : null,
  };
});

ipcMain.handle('cheatsheet:get', () => getCheatsheetState());
ipcMain.handle('cheatsheet:set', (_e, text) => setLiveCheatsheet(text));

ipcMain.handle('transcript:clear', () => {
  transcript.splice(0, transcript.length);
  recentAudioHistory.length = 0;
  cardContexts.clear();
  lastAutoCardId = null;
  gigaamTranscriber?.clearAudio?.();
  return { ok: true };
});

ipcMain.on('ask', (_e, payload) => {
  if (payload && payload.mode === 'recentAudio') send('recent-audio:trigger', { source: 'cue-keyboard', ts: Date.now() });
  if (payload) runFeature(payload.mode, payload.text, { cardId: payload.cardId });
});

ipcMain.on('mic:pcm', (_e, arrayBuffer) => { if (state.capturing) routeAudio('you', arrayBuffer); });
ipcMain.on('system:pcm', (_e, arrayBuffer) => { if (state.capturing) routeAudio('them', arrayBuffer); });
ipcMain.on('audio:flushed', (_e, id) => {
  audioFlushWaiters.get(id)?.();
  audioFlushWaiters.delete(id);
});
ipcMain.on('mouse:ignore', (_e, v) => { if (win) win.setIgnoreMouseEvents(!!v, { forward: true }); });
ipcMain.on('window:drag', (event, payload) => {
  if (!win || event.sender !== win.webContents || !payload) return;
  if (payload.action === 'end') { dragOrigin = null; return; }
  if (!Number.isFinite(payload.x) || !Number.isFinite(payload.y)) return;
  if (payload.action === 'start') {
    const [x, y] = win.getPosition();
    dragOrigin = { x, y, mouseX: payload.x, mouseY: payload.y };
    win.setIgnoreMouseEvents(false);
  } else if (payload.action === 'move' && dragOrigin) {
    win.setPosition(Math.round(dragOrigin.x + payload.x - dragOrigin.mouseX), Math.round(dragOrigin.y + payload.y - dragOrigin.mouseY));
  }
});
ipcMain.on('window:resize', (event, payload) => {
  if (!win || event.sender !== win.webContents || !payload) return;
  const split = isAutoSplitEnabled(store.getSettings());

  if (payload.action === 'reset') {
    resizeOrigin = null;
    if (split) store.setSettings({ autoWindowWidth: null, autoWindowHeight: null });
    else store.setSettings({ windowWidth: null, windowHeight: null });
    applyWindowLayoutForAutoMode(split ? 'them' : 'off');
    return;
  }

  if (payload.action === 'end') {
    if (!resizeOrigin) return;
    const endedSplit = resizeOrigin.split;
    resizeOrigin = null;
    try { win.setResizable(false); } catch (_) {}
    if (!process.env.CUE_NO_PROTECT && WIN_SUPPORTS_CONTENT_PROTECTION) {
      win.setContentProtection(true);
    }
    const b = win.getBounds();
    const patch = endedSplit
      ? { windowX: b.x, windowY: b.y, autoWindowWidth: b.width, autoWindowHeight: b.height }
      : { windowX: b.x, windowY: b.y, windowWidth: b.width, windowHeight: b.height };
    store.setSettings(patch);
    return;
  }

  if (!Number.isFinite(payload.x) || !Number.isFinite(payload.y)) return;

  if (payload.action === 'start') {
    const edge = typeof payload.edge === 'string' && VALID_RESIZE_EDGES.has(payload.edge) ? payload.edge : 'se';
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const workArea = (display && display.workArea) || screen.getPrimaryDisplay().workArea;
    const { minW, maxW, minH, maxH } = resolveWindowSizeForMode(store.getSettings(), workArea, split);
    resizeOrigin = { edge, bounds, mouseX: payload.x, mouseY: payload.y, workArea, minW, maxW, minH, maxH, split };
    win.setIgnoreMouseEvents(false);
    try { win.setResizable(true); } catch (_) {}
    return;
  }

  if (payload.action === 'move' && resizeOrigin) {
    const { edge, bounds: orig, mouseX, mouseY, workArea, minW, maxW, minH, maxH } = resizeOrigin;
    const dx = Math.round(payload.x - mouseX);
    const dy = Math.round(payload.y - mouseY);
    let x = orig.x;
    let y = orig.y;
    let width = orig.width;
    let height = orig.height;
    const right = orig.x + orig.width;
    const bottom = orig.y + orig.height;

    if (edge.includes('e')) {
      const availW = Math.min(maxW, (workArea.x + workArea.width) - orig.x);
      width = Math.max(minW, Math.min(orig.width + dx, Math.max(minW, availW)));
    } else if (edge.includes('w')) {
      const availW = Math.min(maxW, right - workArea.x);
      width = Math.max(minW, Math.min(orig.width - dx, Math.max(minW, availW)));
      x = right - width;
    }

    if (edge.includes('s')) {
      const availH = Math.min(maxH, (workArea.y + workArea.height) - orig.y);
      height = Math.max(minH, Math.min(orig.height + dy, Math.max(minH, availH)));
    } else if (edge.includes('n')) {
      const availH = Math.min(maxH, bottom - workArea.y);
      height = Math.max(minH, Math.min(orig.height - dy, Math.max(minH, availH)));
      y = bottom - height;
    }

    setWinBoundsSafely({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }, true);
  }
});
ipcMain.on('open-pane', (_e, url) => { shell.openExternal(url).catch(() => {}); });
ipcMain.on('app:quit', () => app.quit());
ipcMain.on('log', (_e, msg) => console.log('[renderer]', msg));

ipcMain.handle('permissions:check', () => ({ mic: 'granted', screen: 'granted' }));
ipcMain.handle('permissions:request', () => true);

// -------- shortcuts --------
function registerShortcuts() {
  shortcutState.assist = globalShortcut.register('CommandOrControl+Return', () => {
    send('recent-audio:trigger', { source: 'global-shortcut', ts: Date.now() });
    runFeature('recentAudio', '');
  });
  shortcutState.leetcode = globalShortcut.register('CommandOrControl+H', () => runFeature('leetcode', ''));
  shortcutState.listening = globalShortcut.register('CommandOrControl+Shift+L', () => {
    if (win && !win.isDestroyed()) {
      win.webContents.executeJavaScript('window.__cueToggleListening && window.__cueToggleListening()', true).catch(() => {});
    }
  });
  shortcutState.hide = globalShortcut.register('CommandOrControl+Shift+/', () => send('hide:toggle', {}));
  shortcutState.quit = globalShortcut.register('CommandOrControl+Shift+X', () => app.quit());
  for (const [name, ok] of Object.entries(shortcutState)) {
    if (!ok) console.log('[cue] global shortcut unavailable:', name);
  }
}

// -------- launch --------
function launchApp() {
  const allowMedia = (permission) =>
    permission === 'media' || permission === 'microphone' || permission === 'audioCapture' ||
    permission === 'display-capture' || permission === 'screen';

  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(allowMedia(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowMedia(permission));
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      if (!sources.length) return callback();
      callback({ video: sources[0], audio: 'loopback' });
    }).catch(() => callback());
  }, { useSystemPicker: false });

  createWindow();
  registerShortcuts();
}

app.whenReady().then(() => {
  app.setName(isWindows ? 'MicrosoftEdgeUpdate' : 'cue');
  if (isWindows) {
    process.title = 'MicrosoftEdgeUpdate';
  }
  launchApp();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (gigaamTranscriber) gigaamTranscriber.forceStop().catch(() => {});
});

app.on('window-all-closed', () => {
  app.quit();
});
