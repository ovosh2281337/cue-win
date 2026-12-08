const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');

class GigaamTranscriber {
  constructor({ pythonPath, config = {}, onStatus, onError, onMetrics = () => {}, onVad = () => {}, onInterim = () => {}, onCommitted = () => {}, onAutoTurn = () => {} }) {
    Object.assign(this, { pythonPath, config, onStatus, onError, onMetrics, onVad, onInterim, onCommitted, onAutoTurn });
    this.child = null;
    this.ready = false;
    this.stopping = false;
    this.logTail = '';
    this.requestId = 0;
    this.requests = new Map();
    this.hotkeyLabel = process.platform === 'darwin' ? '⌘+Enter' : 'Ctrl+Enter';
  }

  start() {
    this.onStatus({ status: 'loading', message: 'Загружаю GigaAM v4 CUDA + Silero VAD 6.3…' });
    return new Promise((resolve, reject) => {
      const child = this.child = spawn(this.pythonPath, ['-u', path.join(__dirname, 'gigaam-worker.py')], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          CUE_GIGAAM_CONFIG: JSON.stringify(this.config || {}),
        },
      });
      let settled = false;
      const timer = setTimeout(() => fail(new Error('GigaAM CUDA startup timed out (90s).')), 90000);
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.forceStop();
        reject(error);
      };
      child.stderr.on('data', (data) => { this.logTail = (this.logTail + data).slice(-1500); });
      child.stdin.on('error', (error) => {
        if (!this.stopping) this.onError(error);
      });
      child.once('error', fail);
      child.once('exit', (code) => {
        this.ready = false;
        this.child = null;
        for (const request of this.requests.values()) request.reject(new Error('GigaAM stopped.'));
        this.requests.clear();
        if (!settled) fail(new Error(`GigaAM exited (${code}): ${this.logTail}`));
        else if (!this.stopping) this.onError(new Error(`GigaAM exited (${code}): ${this.logTail}`));
      });
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        try {
          const event = JSON.parse(line);
          if (event.type === 'ready') {
            settled = true;
            clearTimeout(timer);
            this.ready = true;
            this.onStatus({
              ...event,
              status: 'ready',
              message: `Готово (GigaAM v4 CUDA). ${this.hotkeyLabel} — мгновенный ответ.`,
            });
            resolve();
          } else if (event.type === 'status') {
            if (event.status !== 'ready' || !this.requests.size) this.onStatus(event);
          } else if (event.type === 'vad') {
            this.onVad(event);
          } else if (event.type === 'interim') {
            this.onInterim(event);
          } else if (event.type === 'committed') {
            this.onCommitted(event);
          } else if (event.type === 'auto_turn') {
            this.onAutoTurn(event);
          } else if (event.type === 'result') {
            this.requests.get(event.id)?.resolve(event);
            this.requests.delete(event.id);
          } else if (event.type === 'error') {
            const error = new Error(event.message);
            if (event.id !== undefined) {
              this.requests.get(event.id)?.reject(error);
              this.requests.delete(event.id);
            } else if (!settled) fail(error);
            else this.onError(error);
          }
        } catch (error) {
          if (!settled) fail(error);
          else this.onError(error);
        }
      });
    });
  }

  push(channel, pcm, endMs = Date.now()) {
    if (this.stopping) return;
    if (channel !== 'you' && channel !== 'them') throw new Error('Unknown GigaAM audio channel.');
    if (!this.child?.stdin?.writable) return;
    if (this.child.stdin.writableLength > 2 * 1024 * 1024) {
      this.forceStop();
      this.onError(new Error('Streaming VAD audio queue overflowed. Restart capture.'));
      return;
    }
    const buffer = Buffer.from(pcm);
    this.child.stdin.write(JSON.stringify({ type: 'pcm', channel, pcm: buffer.toString('base64'), endMs }) + '\n');
  }

  async recognizeRecent() {
    if (!this.ready || !this.child || this.stopping) {
      throw new Error(`GigaAM ещё не готов. Дождись готовности и повтори ${this.hotkeyLabel}.`);
    }
    this.onStatus({ status: 'transcribing', message: 'Собираю готовый контекст GigaAM v4 CUDA…' });
    const id = ++this.requestId;
    const requestedAtMs = Date.now();
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.requests.delete(id); reject(new Error('GigaAM recognition timed out.')); }, 30000);
        this.requests.set(id, {
          resolve: (result) => {
            clearTimeout(timer);
            const roundTripMs = Date.now() - requestedAtMs;
            const payload = { ...result, roundTripMs };
            this.onMetrics({ ...result.timings, roundTripMs, audioSeconds: result.audioSeconds, asrPasses: result.asrPasses });
            resolve(payload);
          },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        this.child.stdin.write(JSON.stringify({ type: 'recognize', id, requestedAtMs }) + '\n');
      });
    } finally {
      if (this.ready) this.onStatus({ status: 'ready' });
    }
  }

  setConfig(patch) {
    this.config = { ...(this.config || {}), ...(patch || {}) };
    if (!this.stopping && this.child?.stdin?.writable) {
      this.child.stdin.write(JSON.stringify({ type: 'config', ...(patch || {}) }) + '\n');
    }
  }

  clearAudio() {
    if (!this.stopping && this.child?.stdin?.writable) this.child.stdin.write(JSON.stringify({ type: 'clear' }) + '\n');
  }

  async stop() {
    await this.forceStop();
    this.onStatus({ status: 'off', message: 'GigaAM stopped.' });
  }

  forceStop() {
    this.stopping = true;
    this.ready = false;
    this.clearAudio();
    if (this.child) this.child.kill();
    this.child = null;
    return Promise.resolve();
  }
}

module.exports = { GigaamTranscriber };
