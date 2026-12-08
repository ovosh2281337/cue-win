const fs = require('fs');
const path = require('path');

function getCheatsheetsDirCandidates() {
  return [
    path.resolve(__dirname, '..', '..', 'cheatsheets'),
    path.resolve(__dirname, '..', 'cheatsheets'),
    path.resolve(__dirname, '..', '..', '..', 'cheatsheets')
  ];
}

function getDefaultCheatsheetsDir() {
  for (const dir of getCheatsheetsDirCandidates()) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch (_) {}
  }
  return path.resolve(__dirname, '..', '..', 'cheatsheets');
}

/**
 * Resolves the path to the active subject cheatsheet file from env vars.
 * Prefers explicit CUE_CHEATSHEET, otherwise searches CUE_PROFILE under
 * sibling `cheatsheets` directories.
 */
function resolveCheatsheetPath() {
  const explicit = typeof process.env.CUE_CHEATSHEET === 'string'
    ? process.env.CUE_CHEATSHEET.trim()
    : '';
  if (explicit) return explicit;

  const profile = typeof process.env.CUE_PROFILE === 'string'
    ? process.env.CUE_PROFILE.trim()
    : '';
  if (!profile) return '';

  for (const dir of getCheatsheetsDirCandidates()) {
    for (const ext of ['.md', '.txt', '']) {
      const candidate = path.join(dir, `${profile}${ext}`);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch (_) {}
    }
  }

  return path.join(getDefaultCheatsheetsDir(), `${profile}.md`);
}

/**
 * Reads and parses the active cheatsheet synchronously from disk so edits to
 * the markdown file apply on the next request without restarting Cue.
 */
function loadCheatsheet() {
  const filePath = resolveCheatsheetPath();
  if (!filePath) return null;

  try {
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (!content) return null;

    const firstLine = content.split(/\r?\n/).find((line) => line.trim().length > 0) || '';
    const title = firstLine.replace(/^#+\s*/, '').trim().slice(0, 64) || path.basename(filePath, path.extname(filePath));
    const profileEnv = typeof process.env.CUE_PROFILE === 'string' ? process.env.CUE_PROFILE.trim() : '';
    const profile = profileEnv || path.basename(filePath, path.extname(filePath));

    return { profile, title, filePath, content };
  } catch (err) {
    console.warn('[cheatsheet] Failed to load', filePath, err && err.message);
    return null;
  }
}

/**
 * Returns a UI-friendly snapshot of the current session cheatsheet.
 */
function getCheatsheetState() {
  const cs = loadCheatsheet();
  if (!cs) {
    return { active: false, title: '', profile: '', filePath: '', content: '' };
  }
  return {
    active: true,
    title: cs.title,
    profile: cs.profile,
    filePath: cs.filePath,
    content: cs.content
  };
}

/**
 * Updates or clears the active session cheatsheet live without restarting Cue.
 */
function setLiveCheatsheet(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) {
    delete process.env.CUE_CHEATSHEET;
    delete process.env.CUE_PROFILE;
    return { active: false, title: '', profile: '', filePath: '', content: '' };
  }

  const cheatsheetsDir = getDefaultCheatsheetsDir();
  fs.mkdirSync(cheatsheetsDir, { recursive: true });

  const currentPath = resolveCheatsheetPath();
  let targetPath = path.join(cheatsheetsDir, '_live.md');
  if (currentPath) {
    const resolvedCurrent = path.resolve(currentPath);
    const resolvedDir = path.resolve(cheatsheetsDir);
    if (resolvedCurrent.startsWith(resolvedDir + path.sep) && path.basename(resolvedCurrent).startsWith('_')) {
      targetPath = resolvedCurrent;
    }
  }

  fs.writeFileSync(targetPath, text + '\n', 'utf8');
  process.env.CUE_CHEATSHEET = targetPath;
  delete process.env.CUE_PROFILE;
  return getCheatsheetState();
}

/**
 * Formats a cheatsheet into a strict anti-synonym system-prompt section.
 */
function formatCheatsheetBlock(cheatsheet) {
  if (!cheatsheet || !cheatsheet.content) return '';
  return [
    '=== РЕЖИМ ПРЕДМЕТА И ШПАРГАЛКА ===',
    'Отвечай живым разговорным языком кратко, как человек говорит вслух, но строго по шпаргалке ниже:',
    '- Термины, названия, части, префиксы и синтаксис бери ТОЛЬКО из шпаргалки. НЕ меняй их на синонимы, альтернативные переводы или названия из других учебников.',
    '- Объясняй простыми словами и естественно, без канцелярита и зачитывания учебника, сохраняя точные термины.',
    '- Если даны английское и русское названия, сохраняй оба как в шпаргалке.',
    '- Если распознавание (STT) исказило слово, сопоставь его со словарём шпаргалки и отвечай по нужному термину.',
    '- На устные вопросы пиши сразу готовую реплику от первого лица, без вводных слов и без упоминания шпаргалки.',
    '- Если просят написать код, SQL-запрос, процедуру или пример кода — сразу пиши сам рабочий код в блоке кода (```), а не пересказывай его словами; при необходимости добавь 1 короткую строку пояснения.',
    '',
    cheatsheet.content
  ].join('\n');
}

module.exports = {
  resolveCheatsheetPath,
  loadCheatsheet,
  getCheatsheetState,
  setLiveCheatsheet,
  formatCheatsheetBlock
};
