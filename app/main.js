const { app, BrowserWindow, ipcMain, globalShortcut, screen, session, desktopCapturer, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./src/store');
const { captureScreenshot } = require('./src/screen');
const { createLLM } = require('./src/llm');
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
const shortcutState = { assist: false, leetcode: false, listening: false, hide: false, quit: false };

// -------- runtime / capture state --------
const state = { capturing: false, busy: false };
const transcript = []; // { channel, text, ts } — capped at MAX_TRANSCRIPT_TURNS
const MAX_TRANSCRIPT_TURNS = 200;
const recentAudioHistory = [];
const MAX_RECENT_AUDIO_TURNS = 12; // 6 question/answer pairs in session memory

const audioFlushWaiters = new Map();
let audioFlushId = 0;
const STREAM_INACTIVITY_MS = 25000;
const HEDGE_TIMEOUT_MS = 3000;

let gigaamTranscriber = null;
let desiredCaptureState = false;
let captureTransition = Promise.resolve(false);
let autoCaptureTriggered = false;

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

// -------- window --------
function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const W = Math.min(780, workArea.width - 24);
  const H = Math.min(680, workArea.height - 24);

  const savedSettings = store.getSettings();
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

// -------- feature runner --------
async function runFeature(mode, userText) {
  if (state.busy) return;
  const def = MODES[mode];
  if (!def) return;
  state.busy = true;
  let streamSettled = false;

  try {
    const settings = store.getSettings();
    const useConversationHistory = ['recentAudio', 'ask', 'leetcode'].includes(mode);
    const llm = createLLM(settings);
    let gigaamTimings = null;
    let imageDataUrl = null;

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
        gigaamTimings = audioRes.gigaamTimings;
        send('status', { message: `Экран + GigaAM v4 CUDA: ${gigaamTimings.totalMs} мс (сервер ${gigaamTimings.serverMs} мс) · жду LLM…` });
      }
    }

    const userBubble = def.userBubble !== null
      ? def.userBubble
      : mode === 'leetcode'
        ? (userText ? 'С экрана + звук:\n' + userText : 'С экрана')
        : (userText || null);

    send('llm:start', { userBubble, small: !!def.small, source: mode === 'recentAudio' ? 'recent-audio' : null });

    if (!llm.ready) {
      send('llm:error', { message: llm.configurationError || 'Добавь Gemini API Key в Настройках (Ctrl+,).' });
      return;
    }

    const settingsForPrompt = store.getSettings();
    const system = def.buildSystem(settingsForPrompt.aiRules || '');
    const built = def.build({ transcript, userText: userText || '' });

    let watchdog = null;
    let rearm = () => {};
    const stalled = new Promise((_res, reject) => {
      rearm = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => reject(new Error('Модель не отвечает (таймаут). Повтори запрос.')), STREAM_INACTIVITY_MS);
      };
      rearm();
    });

    let answer;
    let winner = null;
    let hedgeTimer = null;
    let attempt2Started = false;
    let completedAttempts = 0;
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const acFallback = new AbortController();
    const turnsList = [...(useConversationHistory ? recentAudioHistory : []), { role: 'user', text: built }];
    const tLlmStart = Date.now();
    let firstTokenRecorded = false;

    const formatFirstTokenStatus = ({ ttftMs, modelName, attemptId, fallbackTotalMs }) => {
      const modelTag = modelName ? ` (${modelName})` : '';
      const retryTag = attemptId === 2 ? ' (попытка #2)' : '';
      const totalSuffix = Number.isFinite(fallbackTotalMs) ? ` (всего ${fallbackTotalMs} мс)` : '';
      const llmPart = `LLM${modelTag} 1-й токен: ${ttftMs} мс${retryTag}${totalSuffix}`;
      return gigaamTimings
        ? `GigaAM v4 CUDA: ${gigaamTimings.totalMs} мс (сервер ${gigaamTimings.serverMs} мс) · ${llmPart}`
        : llmPart;
    };

    const hedgedStream = new Promise((resolve, reject) => {
      const startAttempt = (attemptId, controller) => {
        llm.stream({
          system,
          turns: turnsList,
          imageDataUrl,
          signal: controller.signal,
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
                console.log(`[llm] TTFT=${ttftMs}ms model=${llm.model} attempt=${attemptId}`);
                send('status', { message: formatFirstTokenStatus({ ttftMs, attemptId }) });
              }
              rearm();
              send('llm:token', { text: t });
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
          console.log('[llm] No response within 3s, sending hedge attempt #2...');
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
                    send('status', { message: formatFirstTokenStatus({ ttftMs, modelName: fallbackLlm.model, fallbackTotalMs }) });
                  }
                  rearm();
                  send('llm:token', { text: t });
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
    } finally {
      streamSettled = true;
      clearTimeout(watchdog);
      clearTimeout(hedgeTimer);
      try { ac1.abort(); } catch (_) {}
      try { ac2.abort(); } catch (_) {}
      try { acFallback.abort(); } catch (_) {}
    }

    if (useConversationHistory && answer) {
      recentAudioHistory.push({ role: 'user', text: built }, { role: 'assistant', text: answer });
      if (recentAudioHistory.length > MAX_RECENT_AUDIO_TURNS) {
        recentAudioHistory.splice(0, recentAudioHistory.length - MAX_RECENT_AUDIO_TURNS);
      }
    }
    send('llm:done', {});
  } catch (e) {
    send('llm:error', { message: e && e.message ? e.message : String(e) });
  } finally {
    streamSettled = true;
    state.busy = false;
  }
}

// -------- IPC --------
ipcMain.handle('settings:get', () => store.getSettings());
ipcMain.handle('settings:set', (_e, patch) => store.setSettings(patch));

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
  gigaamTranscriber?.clearAudio?.();
  return { ok: true };
});

ipcMain.on('ask', (_e, payload) => {
  if (payload && payload.mode === 'recentAudio') send('recent-audio:trigger', { source: 'cue-keyboard', ts: Date.now() });
  if (payload) runFeature(payload.mode, payload.text);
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
