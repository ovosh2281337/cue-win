// Prompt definitions for Cue macOS (recentAudio, leetcode/screen+audio, ask, recap).

const { appendAiRules } = require('./profile-context');
const { loadCheatsheet, formatCheatsheetBlock } = require('./cheatsheet');

function formatTranscript(turns, limit) {
  const recent = limit ? turns.slice(-limit) : turns;
  return recent.map((t) => (t.channel === 'them' ? 'Them: ' : 'You: ') + t.text).join('\n');
}

function extractCurrentChannelUtterances(currentText) {
  const text = String(currentText || '').trim();
  if (!text) return [];
  const parts = [];
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const youMatch = /Я\s*\(микрофон\):\s*\n?([\s\S]*?)(?=\n+Собеседник\s*\(наушники\):|$)/i.exec(text);
  const themMatch = /Собеседник\s*\(наушники\):\s*\n?([\s\S]*?)(?=\n+Акустические варианты английских терминов:|$)/i.exec(text);
  if (youMatch && youMatch[1]) {
    const y = norm(youMatch[1]);
    if (y && y !== '(тишина)') parts.push(y);
  }
  if (themMatch && themMatch[1]) {
    const th = norm(themMatch[1]);
    if (th && th !== '(тишина)') parts.push(th);
  }
  if (!parts.length) {
    const single = norm(text);
    if (single) parts.push(single);
  }
  return parts;
}

function buildRecentContextBlock(
  turns,
  { currentText = '', limit = 24, maxAgeMs = 900000, maxChars = 4500, now = Date.now() } = {}
) {
  if (!Array.isArray(turns) || turns.length === 0) return '';
  const currentUtterances = extractCurrentChannelUtterances(currentText);
  // Dedup only the immediate trailing turns that match the current utterance parts so older short replies are never dropped
  const remainingUtterances = currentUtterances.slice();
  const candidates = [];

  for (let i = turns.length - 1; i >= 0 && candidates.length < limit; i--) {
    const t = turns[i];
    if (!t || !t.text) continue;
    if (maxAgeMs > 0 && Number.isFinite(t.ts) && (now - t.ts) > maxAgeMs) break;
    const clean = String(t.text).replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    // Only check the tail window (last 4 entries) against current channel texts
    if (i >= turns.length - 4 && remainingUtterances.length) {
      const matchIdx = remainingUtterances.findIndex((u) => u === clean || (u.endsWith(clean) && clean.length >= 6));
      if (matchIdx >= 0) {
        if (remainingUtterances[matchIdx] === clean) remainingUtterances.splice(matchIdx, 1);
        continue;
      }
    }

    const speaker = t.channel === 'them' ? 'Собеседник' : 'Я';
    candidates.push(`${speaker}: ${clean}`);
  }
  if (!candidates.length) return '';
  candidates.reverse();

  // Keep the most recent turns within maxChars budget
  const picked = [];
  let chars = 0;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const line = candidates[i];
    const nextChars = chars + line.length + (picked.length ? 1 : 0);
    if (picked.length > 0 && nextChars > maxChars) break;
    picked.push(line);
    chars = nextChars;
  }
  picked.reverse();
  return picked.join('\n');
}

function applyRules(prompt, aiRules) {
  return appendAiRules(prompt, aiRules);
}

function appendCheatsheet(prompt, cheatsheet) {
  const block = formatCheatsheetBlock(cheatsheet);
  return block ? prompt + '\n\n' + block : prompt;
}

const BASE_RULES =
  'Отвечай по-русски естественно и понятно. Переходи на другой язык только по прямой просьбе пользователя. Названия технологий, API и код сохраняй в исходном виде. ';

const MODES = {
  recentAudio: {
    needsScreen: false,
    userBubble: null,
    small: false,
    buildSystem(aiRules, cheatsheet = loadCheatsheet()) {
      const commonAudioHeader =
        BASE_RULES +
        'Ты подсказываешь мне, что прямо сейчас сказать вслух на живом собеседовании или разговоре. ' +
        'Пиши ТОЛЬКО готовую живую человеческую реплику от первого лица — разговорным, но технически точным русским языком, одним-двумя короткими абзацами (обычно 2–4 связных предложения), сразу с сути вопроса.\n\n' +
        'Категорически запрещено отвечать как нейронка или учебник:\n' +
        '— НИКАКИХ нумерованных или маркированных списков (никаких «1.», «2.», «-», «•»).\n' +
        '— НИКАКОГО жирного выделения и двоеточий вроде «**Плюсы:**» или «**Избыточность:**».\n' +
        '— НИКАКИХ шапок и вступлений вроде «Основные различия…», «Ограничения паттерна…», «Вот ключевые отличия…», «Подводя итог…».\n' +
        '— НИКАКОГО канцелярита («данный подход», «в свою очередь», «является», «осуществляется», «решают задачу принципиально по-разному»).\n' +
        '— Не обращайся ко мне как бот («Готов к следующим вопросам», «Откройте в вашей системе…») — говори так, будто это я сам отвечаю собеседнику вслух.\n\n' +
        'Пример правильного живого ответа: «В бэггинге деревья учатся параллельно и независимо на случайных подвыборках, как в Random Forest — это хорошо снижает разброс. А в бустинге модели строятся по очереди, каждая следующая исправляет ошибки предыдущей, поэтому смещение падает, но без аккуратной настройки проще переобучиться.»\n\n' +
        'Во входе передаются свежие реплики («Я (микрофон)» и «Собеседник (наушники)»), а также при наличии — недавний предшествующий разговор (включая вводные фразы и реплики, на которые раньше не требовался ответ). ' +
        'Учитывай предшествующий разговор, чтобы не терять постановку задачи, ограничения и прошлые реплики, но отвечай именно на актуальный вопрос или просьбу из свежих реплик. ' +
        'Если в «Собеседник (наушники)» есть осмысленный вопрос или просьба, отвечай именно на него, учитывая сказанное мной в «Я (микрофон)» без лишних повторов. ' +
        'Если «Собеседник (наушники)» пуст («(тишина)»), содержит лишь короткий обрывок или шум, а в «Я (микрофон)» звучит явный вопрос или задача — отвечай на последний осмысленный вопрос из «Я (микрофон)». ' +
        'Постороннюю бытовую болтовню и фразы про саму программу игнорируй.\n\n' +
        'Мысленно восстанавливай огрехи распознавания по контексту («Ютекс» → Mutex, «Гологи/голэнги» → Go/Golang, «Йорпи/Эрб» → ERP, «бэкинг» → бэггинг, «мерики» → метрики) и отвечай сразу по делу. ' +
        'Строку «Акустические варианты английских терминов: ...» используй только про себя для расшифровки и никогда не выводи ни её, ни заголовки каналов. ' +
        'Прошлые сообщения assistant в истории — только твои прежние подсказки, не считай их моими словами. ' +
        'Если прямо просят написать код или SQL — сразу выдай рабочий код в блоке ``` и не больше одной короткой устной фразы.';

      const basePrompt = cheatsheet
        ? appendCheatsheet(
            commonAudioHeader +
            '\nНикогда не упоминай шпаргалку; точные термины, названия и префиксы из неё сохраняй без замены на синонимы.',
            cheatsheet
          )
        : commonAudioHeader +
          '\nПомни: никаких списков, жирных заголовков и учебниковых вступлений — только живая устная речь в 1–2 коротких абзацах.';

      return applyRules(basePrompt, aiRules);
    },
    build(ctx) {
      const prior = buildRecentContextBlock(ctx.transcript || [], { currentText: ctx.userText || '' });
      if (!prior) return ctx.userText;
      return `Недавний разговор до этого (контекст, включая пропущенные фразы):\n${prior}\n\nТекущие реплики (отвечай на них):\n${ctx.userText}`;
    }
  },

  leetcode: {
    needsScreen: true,
    userBubble: null,
    small: false,
    buildSystem(aiRules, cheatsheet = loadCheatsheet()) {
      const screenPrompt =
        BASE_RULES +
        'Ты помогаешь пользователю в реальном времени по скриншоту экрана и, если есть, по свежей речи из микрофона/наушников (GigaAM v4). ' +
        'Внимательно изучи скриншот экрана и сопоставь его с вопросом собеседника или моими словами (если они переданы):\n' +
        '— Если на скриншоте код, ошибка, SQL, схема/диаграмма, тест или учебная задача и собеседник (или я) спрашивает что-то устно — отвечай именно на этот вопрос с опорой на видимое на экране, живым разговорным русским языком от первого лица без канцелярита и лишних заголовков.\n' +
        '— Если речи нет или в задаче/вопросе нужно написать/исправить код или алгоритм — сразу дай понятный краткий подход и чистое рабочее решение в блоке кода (```) на языке с экрана (иначе Python), плюс время/память (Big-O), если уместно.\n' +
        '— Строку «Акустические варианты английских терминов: ...» никогда не выводи наружу.';

      const withCheatsheet = cheatsheet
        ? appendCheatsheet(
            screenPrompt + '\nНикогда не упоминай шпаргалку; точные термины и названия из неё сохраняй без замены на синонимы.',
            cheatsheet
          )
        : screenPrompt;

      return applyRules(withCheatsheet, aiRules);
    },
    build(ctx) {
      if (ctx.userText && ctx.userText.trim()) {
        const prior = buildRecentContextBlock(ctx.transcript || [], { currentText: ctx.userText, limit: 18, maxChars: 3200 });
        const prefix = prior ? `Недавний разговор до этого (контекст):\n${prior}\n\n` : '';
        return prefix + 'Свежая речь во время показа экрана:\n' + ctx.userText + '\n\nОтветь на вопрос с опорой на скриншот экрана и недавний контекст.';
      }
      const recent = buildRecentContextBlock(ctx.transcript || [], { limit: 18, maxChars: 3200 }) || formatTranscript(ctx.transcript || [], 8);
      if (recent) {
        return 'Недавний контекст диалога (если относится к экрану):\n' + recent + '\n\nПосмотри на скриншот и реши задачу или ответь на вопрос с экрана.';
      }
      return 'Посмотри на скриншот и реши задачу, объясни код или ответь на вопрос, показанный на экране.';
    }
  },

  recap: {
    needsScreen: false,
    userBubble: 'Разбор звонка',
    small: true,
    buildSystem(aiRules) {
      return applyRules(
        BASE_RULES + 'Подведи краткий итог разговора по транскрипту:\n' +
        '• Какие темы обсудили\n• Какие вопросы задавали\n• Ключевые данные ответы\n• Слабые места и что можно усилить\n' +
        'Отвечай краткими буллетами без воды.',
        aiRules
      );
    },
    build(ctx) {
      const t = formatTranscript(ctx.transcript, 0);
      return 'Полный транскрипт разговора:\n' + (t || '(пока ничего не записано)') + '\n\nСделай разбор звонка.';
    }
  },

  ask: {
    needsScreen: false,
    userBubble: null,
    small: false,
    buildSystem(aiRules, cheatsheet = loadCheatsheet()) {
      const basePrompt = cheatsheet
        ? appendCheatsheet(
            'Ты помогаешь мне быстро и точно ответить преподавателю или собеседнику на заданный вопрос. ' +
            BASE_RULES +
            'Отвечай сразу по делу, без вводных слов и без упоминания шпаргалки; живым разговорным языком кратко, как человек говорит вслух, сохраняя точные термины и названия из шпаргалки без замены на синонимы. Если просят написать код или SQL — сразу выдай готовый код в блоке кода (```).',
            cheatsheet
          )
        : BASE_RULES +
          'Отвечай сразу по делу, кратко и понятно, без вводных слов. Если просят код — сразу выдай рабочий код в блоке кода (```).';
      return applyRules(basePrompt, aiRules);
    },
    build(ctx) {
      const prior = buildRecentContextBlock(ctx.transcript || [], { currentText: ctx.userText || '', limit: 18, maxChars: 3200 });
      return (prior ? 'Недавний разговор до этого:\n' + prior + '\n\n' : '') + 'Вопрос: ' + ctx.userText;
    }
  }
};

module.exports = { MODES, formatTranscript, buildRecentContextBlock };
