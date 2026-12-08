/* cue renderer — Obsidian HUD state, auto-capture audio, IPC, streaming render. */
(function () {
  const { icon } = window.ICONS;
  const cue = window.cue;
  const $ = (s) => document.querySelector(s);
  const isWindows = cue.platform === 'win32';
  const isMac = cue.platform === 'darwin';

  const HOTKEYS = isMac
    ? {
        audio: '⌘⏎',
        screen: '⌘H',
        rec: '⌘⇧L',
        hide: '⌘⇧/',
        settings: '⌘,',
        quit: '⌘⇧X',
        undo: '⌘Z'
      }
    : {
        audio: 'Ctrl+↵',
        screen: 'Ctrl+H',
        rec: 'Ctrl+Shift+L',
        hide: 'Ctrl+Shift+/',
        settings: 'Ctrl+,',
        quit: 'Ctrl+Shift+X',
        undo: 'Ctrl+Z'
      };

  // ---- paint icons -------------------------------------------------------
  const setIc = (selector, name, size) => {
    const el = document.querySelector(selector);
    if (el) el.innerHTML = icon(name, { size });
  };
  setIc('#context-pill .ic', 'book', 13);
  setIc('.tb-hide .chev', 'chevron-down', 14);
  setIc('#quit-btn', 'x', 14);
  setIc('.act[data-mode="recentAudio"] .ic', 'mic', 14);
  setIc('.act[data-mode="leetcode"] .ic', 'monitor', 14);
  setIc('.act[data-mode="recap"] .ic', 'clipboard', 14);
  setIc('#history-btn .ic', 'message-square-text', 14);
  setIc('#more-btn .ic', 'settings', 14);
  setIc('#send-btn', 'arrow-up', 15);

  // ---- state -------------------------------------------------------------
  let settings = null;
  let cheatsheetState = { active: false, title: '', filePath: '', content: '' };
  let cheatsheetDirty = false;
  let busy = false;
  let activeCardId = null;
  let pinnedAnswerEl = null;
  let pinnedScrollContainer = null;
  let pinRafId = 0;
  let lastProgrammaticScrollTop = -1;
  const MAX_RESPONSES = 20;
  const MAX_CARDS = 12;
  const cards = new Map();
  const cardOrder = [];
  const slotCards = [null, null];
  let latestSlotIdx = -1;
  let autoSplitActive = false;
  let autoComposerExpanded = false;
  let normalCustomSized = false;

  const panelWrap = $('#panel-wrap');
  const questionTabs = $('#question-tabs');
  const messages = $('#messages');
  const autoSplitGrid = $('#auto-split-grid');
  const autoCompactBar = $('#auto-compact-bar');
  const autoCollapseComposerBtn = $('#auto-collapse-composer-btn');
  const slotEls = [$('#auto-slot-0'), $('#auto-slot-1')];
  const slotBodyEls = [$('#auto-slot-body-0'), $('#auto-slot-body-1')];
  const input = $('#input');
  const placeholder = $('#placeholder');
  const composer = $('#composer');

  // ---- answer scroll pinning (pin to start of response) ------------------
  function cancelAnswerPin() {
    pinnedAnswerEl = null;
    pinnedScrollContainer = null;
    lastProgrammaticScrollTop = -1;
    if (pinRafId) { cancelAnimationFrame(pinRafId); pinRafId = 0; }
  }

  function bindScrollCancel(container) {
    if (!container) return;
    const cancelIfTarget = () => {
      if (!pinnedScrollContainer || pinnedScrollContainer === container) cancelAnswerPin();
    };
    container.addEventListener('wheel', cancelIfTarget, { passive: true });
    container.addEventListener('pointerdown', cancelIfTarget, { passive: true });
    container.addEventListener('touchstart', cancelIfTarget, { passive: true });
    container.addEventListener('scroll', () => {
      if (!pinnedAnswerEl || pinnedScrollContainer !== container || lastProgrammaticScrollTop < 0) return;
      if (Math.abs(container.scrollTop - lastProgrammaticScrollTop) > 2) {
        cancelAnswerPin();
      }
    }, { passive: true });
  }
  bindScrollCancel(messages);
  bindScrollCancel(slotBodyEls[0]);
  bindScrollCancel(slotBodyEls[1]);

  function getAnswerStartScrollTop(containerEl, element) {
    const mRect = containerEl.getBoundingClientRect();
    const eRect = element.getBoundingClientRect();
    return Math.max(0, Math.round(containerEl.scrollTop + (eRect.top - mRect.top) - 8));
  }

  function flushAnswerPin(releaseAfter = false) {
    const el = pinnedAnswerEl;
    const scroller = pinnedScrollContainer || messages;
    if (!el || !scroller || !el.isConnected || !scroller.contains(el)) {
      cancelAnswerPin();
      return;
    }
    const targetTop = getAnswerStartScrollTop(scroller, el);
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const nextTop = Math.min(targetTop, maxTop);
    if (Math.abs(scroller.scrollTop - nextTop) >= 1) {
      scroller.scrollTop = nextTop;
    }
    lastProgrammaticScrollTop = scroller.scrollTop;
    window.scrollTo(0, 0);
    if (releaseAfter) {
      pinnedAnswerEl = null;
      pinnedScrollContainer = null;
      lastProgrammaticScrollTop = -1;
    }
  }

  function scheduleAnswerPin(element, releaseAfter = false) {
    if (!element || pinnedAnswerEl !== element) return;
    if (pinRafId) cancelAnimationFrame(pinRafId);
    pinRafId = requestAnimationFrame(() => {
      pinRafId = 0;
      flushAnswerPin(releaseAfter);
    });
  }

  function revealAnswerStart(element, container = null) {
    if (!element) return;
    const scroller = container || messages;
    pinnedAnswerEl = element;
    pinnedScrollContainer = scroller;
    lastProgrammaticScrollTop = scroller.scrollTop;
    scheduleAnswerPin(element, false);
  }

  function getCardScrollContainer(card) {
    if (!card) return null;
    if (autoSplitActive) {
      const idx = slotCards.indexOf(card.cardId);
      return idx >= 0 ? slotBodyEls[idx] : null;
    }
    return card.cardId === activeCardId ? messages : null;
  }

  // ---- markdown render ---------------------------------------------------
  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function renderMarkdown(text) {
    const lines = String(text || '').split('\n');
    let html = '', inCode = false, inList = false, buf = [];
    const flushP = () => { if (buf.length) { html += '<p>' + inline(buf.join(' ')) + '</p>'; buf = []; } };
    const inline = (s) => esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    for (const raw of lines) {
      const line = raw;
      if (/^```/.test(line.trim())) {
        if (!inCode) { flushP(); if (inList) { html += '</ul>'; inList = false; } html += '<pre><code>'; inCode = true; }
        else { html += '</code></pre>'; inCode = false; }
        continue;
      }
      if (inCode) { html += esc(line) + '\n'; continue; }
      if (/^\s*[-*]\s+/.test(line)) { flushP(); if (!inList) { html += '<ul>'; inList = true; } html += '<li>' + inline(line.replace(/^\s*[-*]\s+/, '')) + '</li>'; continue; }
      if (line.trim() === '') { flushP(); if (inList) { html += '</ul>'; inList = false; } continue; }
      buf.push(line.trim());
    }
    flushP();
    if (inList) html += '</ul>';
    if (inCode) html += '</code></pre>';
    return html;
  }

  function isAutoSplitEnabled(mode) {
    return mode === 'them' || mode === 'both';
  }

  function getCardCharLength(card) {
    if (!card || !card.turns) return 0;
    let total = 0;
    for (const t of card.turns.values()) {
      total += (t.aiEl && t.aiEl.dataset.raw ? t.aiEl.dataset.raw.length : 0);
    }
    return total;
  }

  function syncTabsVisibility() {
    if (!questionTabs) return;
    if (autoSplitActive) {
      questionTabs.classList.toggle('hidden', cardOrder.length <= 2);
      return;
    }
    questionTabs.classList.toggle('hidden', cardOrder.length === 0);
  }

  function refreshBusyFromCards() {
    let anyManualStreaming = false;
    for (const c of cards.values()) {
      if (c.streamingCount > 0 && !c.isAuto) { anyManualStreaming = true; break; }
    }
    setBusy(anyManualStreaming);
  }

  function syncCompactBarState() {
    if (panelWrap) {
      panelWrap.classList.toggle('auto-split', autoSplitActive);
      panelWrap.classList.toggle('auto-compact', autoSplitActive && !autoComposerExpanded);
      panelWrap.classList.toggle('custom-sized', !autoSplitActive && normalCustomSized);
    }
    if (messages) messages.classList.toggle('hidden', autoSplitActive);
    if (autoSplitGrid) autoSplitGrid.classList.toggle('hidden', !autoSplitActive);
    if (autoCompactBar) autoCompactBar.classList.toggle('hidden', !(autoSplitActive && !autoComposerExpanded));
    if (autoCollapseComposerBtn) autoCollapseComposerBtn.classList.toggle('hidden', !autoSplitActive);
  }

  function updateSlotPlaceholders() {
    const meta = getActiveProviderMeta(settings);
    for (let i = 0; i < 2; i++) {
      const body = slotBodyEls[i];
      if (!body) continue;
      let ph = body.querySelector('.auto-slot-placeholder');
      const hasCard = !!(slotCards[i] && cards.has(slotCards[i]));
      if (hasCard) {
        if (ph) ph.classList.add('hidden');
        continue;
      }
      if (!ph) {
        ph = document.createElement('div');
        ph.className = 'auto-slot-placeholder';
        body.appendChild(ph);
      }
      ph.classList.remove('hidden');
      ph.innerHTML = '';
      const msg = document.createElement('div');
      msg.textContent = i === 0
        ? 'Первый ответ появится здесь автоматически — руки можно не держать на клавиатуре.'
        : 'Следующий ответ придёт сюда — левая колонка останется неподвижной, пока ты её дочитываешь.';
      ph.appendChild(msg);
      if (i === 0 && !meta.isReady) {
        const warn = document.createElement('div');
        warn.className = 'hk-warn auto-slot-warn';
        const txt = document.createElement('span');
        txt.textContent = meta.warnText;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Настроить API';
        btn.addEventListener('click', () => openSettings('keys'));
        warn.append(txt, btn);
        ph.appendChild(warn);
      }
    }
  }

  function renderSplitSlots() {
    for (const c of cards.values()) {
      const inSlot = autoSplitActive && slotCards.includes(c.cardId);
      if (!inSlot) {
        c.paneEl.classList.toggle('hidden', autoSplitActive || c.cardId !== activeCardId);
        if (c.paneEl.parentNode !== messages) {
          messages.appendChild(c.paneEl);
        }
      }
    }
    if (!autoSplitActive) {
      syncTabsVisibility();
      return;
    }

    for (let i = 0; i < 2; i++) {
      const slotEl = slotEls[i];
      const bodyEl = slotBodyEls[i];
      if (!slotEl || !bodyEl) continue;

      const cid = slotCards[i];
      const card = cid && cards.has(cid) ? cards.get(cid) : null;
      if (!card) slotCards[i] = null;

      if (card) {
        card.unread = false;
        card.paneEl.classList.remove('hidden');
        if (card.paneEl.parentNode !== bodyEl) {
          bodyEl.appendChild(card.paneEl);
        }
      }

      const isStreaming = !!(card && card.streamingCount > 0);
      const isLive = !!(card && i === latestSlotIdx);
      const isPrevious = !!(card && !isLive);
      slotEl.classList.toggle('is-empty', !card);
      slotEl.classList.toggle('is-live', isLive);
      slotEl.classList.toggle('is-previous', isPrevious);
      slotEl.classList.toggle('is-streaming', isStreaming);
      slotEl.classList.toggle('is-selected', !!(card && card.cardId === activeCardId));

      const badgeEl = slotEl.querySelector('.auto-slot-badge');
      if (badgeEl) {
        if (!card) badgeEl.textContent = i === 0 ? 'СЛОТ 1' : 'СЛОТ 2';
        else if (isStreaming) badgeEl.textContent = 'СТРИМ';
        else if (isLive) badgeEl.textContent = 'НОВЫЙ';
        else badgeEl.textContent = 'ПРЕДЫДУЩИЙ';
      }

      const titleEl = slotEl.querySelector('.auto-slot-title');
      if (titleEl) {
        titleEl.textContent = card ? (card.title || 'Вопрос') : (i === 0 ? 'Ожидание вопроса' : 'Следующий вопрос');
      }

      const closeBtn = slotEl.querySelector('.auto-slot-close');
      if (closeBtn) closeBtn.classList.toggle('hidden', !card);
    }

    updateSlotPlaceholders();
    for (const c of cards.values()) updateCardTabVisual(c);
    syncTabsVisibility();
  }

  function assignCardToSlot(cardId) {
    if (!autoSplitActive || !cards.has(cardId)) return -1;
    const existingIdx = slotCards.indexOf(cardId);
    if (existingIdx >= 0) {
      latestSlotIdx = existingIdx;
      renderSplitSlots();
      return existingIdx;
    }

    let targetIdx = slotCards[0] ? (slotCards[1] ? -1 : 1) : 0;
    if (targetIdx < 0) {
      const otherIdx = latestSlotIdx === 0 ? 1 : 0;
      const curIdx = 1 - otherIdx;
      const curCard = cards.get(slotCards[curIdx]);
      const otherCard = cards.get(slotCards[otherIdx]);
      const now = Date.now();
      const curStreaming = !!(curCard && curCard.streamingCount > 0);
      const otherStreaming = !!(otherCard && otherCard.streamingCount > 0);

      if (otherStreaming && !curStreaming) {
        targetIdx = curIdx;
      } else if (
        curCard && otherCard && !curStreaming &&
        (now - (curCard.lastActivityAt || 0)) < 10000 &&
        getCardCharLength(curCard) < 70 &&
        getCardCharLength(otherCard) >= 90 &&
        (now - (otherCard.lastActivityAt || 0)) < 25000
      ) {
        // Burst protection: overwrite a brief noise/blip card instead of a substantial recent answer
        targetIdx = curIdx;
      } else {
        targetIdx = otherIdx;
      }
    }

    slotCards[targetIdx] = cardId;
    latestSlotIdx = targetIdx;
    renderSplitSlots();
    return targetIdx;
  }

  function seedSlotsFromRecentCards() {
    if (!autoSplitActive) return;
    if (slotCards[0] && !cards.has(slotCards[0])) slotCards[0] = null;
    if (slotCards[1] && !cards.has(slotCards[1])) slotCards[1] = null;
    if (slotCards[0] || slotCards[1]) {
      renderSplitSlots();
      return;
    }
    const recent = cardOrder.slice(-2);
    if (recent.length === 1) {
      slotCards[0] = recent[0];
      latestSlotIdx = 0;
    } else if (recent.length === 2) {
      slotCards[0] = recent[0];
      slotCards[1] = recent[1];
      latestSlotIdx = 1;
    } else {
      latestSlotIdx = -1;
    }
    renderSplitSlots();
  }

  function updateCardTabVisual(card) {
    if (!card || !card.tabEl) return;
    card.tabEl.classList.toggle('active', card.cardId === activeCardId);
    card.tabEl.classList.toggle('unread', !!card.unread && card.cardId !== activeCardId && !slotCards.includes(card.cardId));
    card.tabEl.classList.toggle('streaming', (card.streamingCount || 0) > 0);
    card.tabEl.setAttribute('aria-selected', String(card.cardId === activeCardId));
    if (card.titleEl) card.titleEl.textContent = card.title || 'Вопрос';
  }

  function selectCard(cardId) {
    if (!cards.has(cardId)) return;
    if (autoSplitActive) {
      activeCardId = cardId;
      let idx = slotCards.indexOf(cardId);
      if (idx < 0) {
        const curLive = latestSlotIdx >= 0 ? latestSlotIdx : 0;
        const other = 1 - curLive;
        const otherStreaming = !!(slotCards[other] && cards.get(slotCards[other])?.streamingCount > 0);
        idx = !slotCards[0] ? 0 : (!slotCards[1] ? 1 : (otherStreaming ? curLive : other));
        slotCards[idx] = cardId;
      }
      renderSplitSlots();
      const card = cards.get(cardId);
      const bodyEl = slotBodyEls[idx];
      const latestTurn = card.latestTurnId ? card.turns.get(card.latestTurnId) : null;
      if (latestTurn && latestTurn.aiEl && bodyEl) {
        revealAnswerStart(latestTurn.aiEl, bodyEl);
      }
      return;
    }

    if (activeCardId && cards.has(activeCardId) && activeCardId !== cardId) {
      cards.get(activeCardId).lastScrollTop = messages.scrollTop;
    }
    activeCardId = cardId;
    const card = cards.get(cardId);
    const wasUnread = !!card.unread;
    card.unread = false;
    for (const c of cards.values()) {
      c.paneEl.classList.toggle('hidden', c.cardId !== cardId);
      updateCardTabVisual(c);
    }
    if (card.tabEl && card.tabEl.scrollIntoView) {
      card.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    const latestTurn = card.latestTurnId ? card.turns.get(card.latestTurnId) : null;
    if (latestTurn && latestTurn.aiEl && (card.streamingCount > 0 || wasUnread)) {
      revealAnswerStart(latestTurn.aiEl, messages);
    } else if (card.paneEl.lastElementChild) {
      messages.scrollTop = card.lastScrollTop ?? Math.max(0, messages.scrollHeight - messages.clientHeight);
    }
  }

  function closeCard(cardId) {
    const card = cards.get(cardId);
    if (!card) return;
    const idx = cardOrder.indexOf(cardId);
    if (idx >= 0) cardOrder.splice(idx, 1);
    const slotIdx = slotCards.indexOf(cardId);
    if (slotIdx >= 0) {
      slotCards[slotIdx] = null;
      if (latestSlotIdx === slotIdx) {
        const otherIdx = 1 - slotIdx;
        latestSlotIdx = slotCards[otherIdx] ? otherIdx : -1;
      }
    }
    card.tabEl.remove();
    card.paneEl.remove();
    cards.delete(cardId);
    if (activeCardId === cardId) {
      const nextId = cardOrder[Math.min(idx, cardOrder.length - 1)] || null;
      activeCardId = null;
      if (nextId && !autoSplitActive) selectCard(nextId);
      else if (nextId) activeCardId = nextId;
      else showHotkeyHelp();
    }
    renderSplitSlots();
    refreshBusyFromCards();
  }

  function ensureCard({ cardId, title, isAuto, focusPolicy }) {
    const helpCard = document.getElementById('hotkey-help-card');
    if (helpCard) helpCard.remove();

    let card = cards.get(cardId);
    const isNew = !card;
    if (isNew) {
      while (cardOrder.length >= MAX_CARDS) {
        const dropId = cardOrder.find((id) =>
          id !== activeCardId &&
          !slotCards.includes(id) &&
          !(cards.get(id)?.streamingCount > 0)
        ) || cardOrder.find((id) => !(cards.get(id)?.streamingCount > 0)) || cardOrder[0];
        if (!dropId) break;
        closeCard(dropId);
      }

      const paneEl = document.createElement('div');
      paneEl.className = 'card-pane hidden';
      paneEl.dataset.cardId = cardId;
      messages.appendChild(paneEl);

      const tabEl = document.createElement('div');
      tabEl.className = 'q-tab';
      tabEl.setAttribute('role', 'tab');
      tabEl.tabIndex = 0;

      const dotEl = document.createElement('span');
      dotEl.className = 'q-tab-dot';
      tabEl.appendChild(dotEl);

      if (isAuto) {
        const autoTag = document.createElement('span');
        autoTag.className = 'q-tab-auto';
        autoTag.textContent = 'Авто';
        tabEl.appendChild(autoTag);
      }

      const titleEl = document.createElement('span');
      titleEl.className = 'q-tab-title';
      titleEl.textContent = title || 'Вопрос';
      tabEl.appendChild(titleEl);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'q-tab-close';
      closeBtn.textContent = '×';
      closeBtn.title = 'Закрыть карточку';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeCard(cardId);
      });
      tabEl.appendChild(closeBtn);

      tabEl.addEventListener('click', () => selectCard(cardId));
      tabEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectCard(cardId);
        }
      });

      if (questionTabs) questionTabs.appendChild(tabEl);

      card = {
        cardId,
        title: title || 'Вопрос',
        isAuto: !!isAuto,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        tabEl,
        titleEl,
        paneEl,
        turns: new Map(),
        latestTurnId: null,
        streamingCount: 0,
        unread: false,
        lastScrollTop: null,
      };
      cards.set(cardId, card);
      cardOrder.push(cardId);
      syncTabsVisibility();
    } else {
      if (title && !card.title) card.title = title;
      card.lastActivityAt = Date.now();
    }

    if (autoSplitActive) {
      assignCardToSlot(cardId);
      if (focusPolicy === 'focus' || !activeCardId || !cards.has(activeCardId) || !slotCards.includes(activeCardId)) {
        activeCardId = cardId;
      }
      renderSplitSlots();
      return card;
    }

    const hadActive = !!(activeCardId && cards.has(activeCardId));
    const shouldFocus =
      focusPolicy === 'focus' ||
      (focusPolicy === 'keep-if-reading' && !hadActive) ||
      (!focusPolicy && !hadActive);

    if (shouldFocus) {
      selectCard(cardId);
    } else if (cardId !== activeCardId) {
      card.unread = true;
      updateCardTabVisual(card);
    }
    return card;
  }

  function clearMessages() {
    cancelAnswerPin();
    for (const c of cards.values()) {
      c.tabEl.remove();
      c.paneEl.remove();
    }
    cards.clear();
    cardOrder.length = 0;
    slotCards[0] = null;
    slotCards[1] = null;
    latestSlotIdx = -1;
    activeCardId = null;
    messages.innerHTML = '';
    renderSplitSlots();
  }

  function startCardAi(card, turnId, small) {
    const tid = turnId || 't-default';
    const aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    aiEl.dataset.raw = '';
    const caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(caretEl);
    card.paneEl.appendChild(aiEl);
    const tObj = { turnId: tid, aiEl, caretEl, finished: false };
    card.turns.set(tid, tObj);
    card.latestTurnId = tid;
    const scroller = getCardScrollContainer(card);
    if (scroller) revealAnswerStart(aiEl, scroller);
    return tObj;
  }

  function resolveTurn(card, turnId) {
    const tid = turnId || card.latestTurnId;
    if (tid && card.turns.has(tid)) return card.turns.get(tid);
    return null;
  }

  function appendToken(cardId, turnId, t) {
    const id = cardId || activeCardId || cardOrder[cardOrder.length - 1] || 'q-default';
    const card = cards.get(id) || ensureCard({ cardId: id, title: 'Ответ', isAuto: false, focusPolicy: 'focus' });
    const tObj = resolveTurn(card, turnId) || startCardAi(card, turnId, false);
    const aiEl = tObj.aiEl;
    if (!aiEl) return;
    aiEl.dataset.raw += t;
    const span = document.createElement('span');
    span.className = 'w';
    span.textContent = t;
    if (tObj.caretEl && tObj.caretEl.parentNode === aiEl) {
      aiEl.insertBefore(span, tObj.caretEl);
    } else {
      aiEl.appendChild(span);
    }
    const scroller = getCardScrollContainer(card);
    if (scroller && t && pinnedAnswerEl === aiEl) {
      scheduleAnswerPin(aiEl, false);
    }
  }

  function finalizeCardAi(cardId, turnId) {
    const id = cardId || activeCardId || cardOrder[cardOrder.length - 1];
    const card = id ? cards.get(id) : null;
    if (!card) {
      refreshBusyFromCards();
      return;
    }
    const tObj = resolveTurn(card, turnId);
    if (tObj && !tObj.finished) {
      tObj.finished = true;
      card.streamingCount = Math.max(0, (card.streamingCount || 0) - 1);
      card.lastActivityAt = Date.now();
      if (tObj.aiEl) {
        const finishedEl = tObj.aiEl;
        const raw = finishedEl.dataset.raw || '';
        finishedEl.innerHTML = renderMarkdown(raw);
        tObj.caretEl = null;
        const scroller = getCardScrollContainer(card);
        if (scroller && pinnedAnswerEl === finishedEl && raw.trim()) {
          flushAnswerPin(false);
          scheduleAnswerPin(finishedEl, true);
        } else if (pinnedAnswerEl === finishedEl) {
          cancelAnswerPin();
        }
      }
    }
    updateCardTabVisual(card);
    if (autoSplitActive) renderSplitSlots();
    refreshBusyFromCards();
  }

  let busyFailsafe = null;
  function setBusy(v) {
    busy = v;
    const sendBtn = $('#send-btn');
    if (sendBtn) sendBtn.classList.toggle('busy', v);
    clearTimeout(busyFailsafe);
    if (v) {
      busyFailsafe = setTimeout(() => {
        busy = false;
        if (sendBtn) sendBtn.classList.toggle('busy', false);
      }, 90000);
    }
  }

  // ---- status & toast ----------------------------------------------------
  let statusTimer = null;
  function showStatus(message, button) {
    let el = document.getElementById('cue-status');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cue-status';
      const panelMain = document.getElementById('panel-main');
      const compactBar = document.getElementById('auto-compact-bar');
      const actionRow = document.getElementById('action-row');
      if (panelMain && compactBar && compactBar.parentNode === panelMain) {
        panelMain.insertBefore(el, compactBar);
      } else if (panelMain && actionRow && actionRow.parentNode === panelMain) {
        panelMain.insertBefore(el, actionRow);
      } else if (panelMain) {
        panelMain.appendChild(el);
      }
    }
    el.textContent = message;
    if (button) el.appendChild(button);
    el.classList.add('show');
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => el.classList.remove('show'), button ? 30000 : 12000);
  }

  let toastTimer = null;
  function showToast(message, ms = 2200) {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      document.getElementById('app').appendChild(el);
    }
    clearTimeout(toastTimer);
    el.textContent = message;
    el.classList.add('show');
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  // ---- empty state: clear hotkey guide -----------------------------------
  function showHotkeyHelp() {
    clearMessages();
    const card = document.createElement('div');
    card.id = 'hotkey-help-card';

    const items = [
      [HOTKEYS.audio, 'Ответить по звуку', 'Речь из наушников + микрофона → LLM'],
      [HOTKEYS.screen, 'С экрана', 'Скриншот + речь, код или задача'],
      [HOTKEYS.rec, 'Запись звука', 'Включить / поставить на паузу'],
      [HOTKEYS.hide, 'Скрыть окно', 'Свернуть / развернуть панель'],
      [HOTKEYS.settings, 'Настройки', 'API ключ, модель, шпаргалка, правила'],
      [HOTKEYS.quit, 'Выход', 'Полностью закрыть Cue']
    ];

    const gridHtml = items.map(([key, title, desc]) =>
      `<div class="hk-row"><kbd>${esc(key)}</kbd><div class="hk-row-text"><span class="hk-row-title">${esc(title)}</span><span class="hk-row-desc">${esc(desc)}</span></div></div>`
    ).join('');

    const currentAuto = (settings && settings.localGigaam && settings.localGigaam.autoMode) || 'off';
    const subHint = currentAuto === 'off'
      ? 'и запись запускаются автоматически. Жми клавишу вручную или включи «Авто» вверху.'
      : 'и запись работают с Авто-режимом (Smart Turn v3 + Decisions). Ручной Ctrl+↵ тоже доступен.';

    card.innerHTML =
      '<div class="hk-card-head">' +
        '<span class="hk-card-title">Управление с клавиатуры</span>' +
      '</div>' +
      '<p class="hk-card-sub">' + (isMac ? 'GigaAM v4 MLX ' : 'GigaAM v4 CUDA ') + subHint + '</p>' +
      `<div class="hk-grid">${gridHtml}</div>`;

    const meta = getActiveProviderMeta(settings);
    if (!meta.isReady) {
      const warn = document.createElement('div');
      warn.className = 'hk-warn';
      const txt = document.createElement('span');
      txt.textContent = meta.warnText;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Настроить API';
      btn.addEventListener('click', () => openSettings('keys'));
      warn.append(txt, btn);
      card.appendChild(warn);
    }

    messages.appendChild(card);
    if (autoSplitActive) renderSplitSlots();
  }

  function applyPlatformLabels() {
    const map = {
      '#listen-kbd': HOTKEYS.rec,
      '#hide-kbd': HOTKEYS.hide,
      '#assist-shortcut-hint': HOTKEYS.audio,
      '#screen-shortcut-hint': HOTKEYS.screen,
      '#settings-kbd': HOTKEYS.settings,
      '#hk-audio': HOTKEYS.audio,
      '#hk-screen': HOTKEYS.screen,
      '#hk-rec': HOTKEYS.rec,
      '#hk-hide': HOTKEYS.hide,
      '#hk-quit': HOTKEYS.quit,
      '#ac-kbd-audio': HOTKEYS.audio,
      '#ac-kbd-screen': HOTKEYS.screen
    };
    for (const [sel, val] of Object.entries(map)) {
      const el = $(sel);
      if (el) el.textContent = val;
    }
    if (placeholder) {
      placeholder.innerHTML = isMac
        ? 'Спроси текстом и нажми <kbd>⏎</kbd> — или <kbd>⌘</kbd><kbd>⏎</kbd> по звуку'
        : 'Спроси текстом и нажми <kbd>Enter</kbd> — или <kbd>Ctrl</kbd><kbd>⏎</kbd> по звуку';
    }
    const stopBtn = $('#stop-btn');
    if (stopBtn) stopBtn.title = `Включить / остановить запись (${HOTKEYS.rec})`;
    const hideBtn = $('#hide-btn');
    if (hideBtn) hideBtn.title = `Скрыть / показать панель (${HOTKEYS.hide})`;
    const quitBtn = $('#quit-btn');
    if (quitBtn) quitBtn.title = `Выйти из Cue (${HOTKEYS.quit})`;
    const moreBtn = $('#more-btn');
    if (moreBtn) moreBtn.title = `Настройки (${HOTKEYS.settings})`;
    const sendBtn = $('#send-btn');
    if (sendBtn) sendBtn.title = `Отправить текстом (Enter) · По звуку (${HOTKEYS.audio})`;
  }

  function updateContextBadge() {
    const pill = $('#context-pill');
    const pillLabel = $('#context-pill-label');
    const csMeta = $('#cs-meta');
    if (cheatsheetState && cheatsheetState.active) {
      if (pill) {
        pill.classList.add('active');
        pill.title = 'Шпаргалка активна: ' + (cheatsheetState.title || cheatsheetState.filePath) + ' (нажми, чтобы изменить)';
      }
      if (pillLabel) pillLabel.textContent = cheatsheetState.title || 'Шпаргалка';
      if (csMeta) {
        csMeta.textContent = `Активна (${cheatsheetState.content.length} симв.)`;
        csMeta.classList.add('active');
      }
    } else {
      if (pill) {
        pill.classList.remove('active');
        pill.title = 'Шпаргалка не выбрана — общий режим (нажми, чтобы вставить текст)';
      }
      if (pillLabel) pillLabel.textContent = 'Общий режим';
      if (csMeta) {
        csMeta.textContent = 'Общий режим (пусто)';
        csMeta.classList.remove('active');
      }
    }
  }

  function parseHttpUrl(raw) {
    try {
      const u = new URL(String(raw || '').trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u;
    } catch {
      return null;
    }
  }

  function isLocalUrl(raw) {
    const u = parseHttpUrl(raw);
    if (!u) return false;
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0';
  }

  function getActiveProviderMeta(cfg) {
    const provider = cfg && cfg.provider === 'openai' ? 'openai' : 'gemini';
    if (provider === 'openai') {
      const baseUrl = (cfg && cfg.openaiBaseUrl ? String(cfg.openaiBaseUrl).trim() : '') || 'https://api.openai.com/v1';
      const parsedUrl = parseHttpUrl(baseUrl);
      const local = isLocalUrl(baseUrl);
      const key = (cfg && cfg.apiKeys && cfg.apiKeys.openai ? String(cfg.apiKeys.openai).trim() : '');
      const model = (cfg && cfg.models && cfg.models.openai && cfg.models.openai.fast ? String(cfg.models.openai.fast).trim() : '') || 'gpt-4o-mini';
      const host = parsedUrl ? parsedUrl.host : '';
      if (!parsedUrl) {
        return {
          provider, model, baseUrl, host, isReady: false,
          badgeText: `${model} · проверь URL`,
          warnText: 'Некорректный Base URL для OpenAI-совместимого API — проверь в Настройках',
          tooltip: 'OpenAI-совместимый API (ошибка URL) · Настройки (Ctrl+,)',
        };
      }
      if (!key && !local) {
        return {
          provider, model, baseUrl, host, isReady: false,
          badgeText: `${model} · нет ключа`,
          warnText: 'Не задан API ключ для OpenAI-совместимого API — вставь его в Настройки или .env',
          tooltip: `OpenAI API (${host}) · нет ключа · Настройки (Ctrl+,)`,
        };
      }
      return {
        provider, model, baseUrl, host, isReady: true,
        badgeText: model,
        warnText: '',
        tooltip: `OpenAI API (${host}) · ${model} · Настройки (Ctrl+,)`,
      };
    }

    const model = (cfg && cfg.models && cfg.models.gemini && cfg.models.gemini.fast ? String(cfg.models.gemini.fast).trim() : '') || 'gemini-3.5-flash-lite';
    const hasKey = !!(cfg && cfg.apiKeys && cfg.apiKeys.gemini && String(cfg.apiKeys.gemini).trim());
    return {
      provider: 'gemini', model, baseUrl: '', host: 'Gemini', isReady: hasKey,
      badgeText: hasKey ? model : `${model} · нет ключа`,
      warnText: 'Не задан Gemini API ключ — вставь его в Настройки или .env',
      tooltip: `Gemini API · ${model} · Настройки (Ctrl+,)`,
    };
  }

  function updateModelBadge() {
    const chip = $('#model-chip');
    const label = $('#model-chip-label');
    if (!settings) return;
    const meta = getActiveProviderMeta(settings);
    if (label) label.textContent = meta.badgeText;
    if (chip) {
      chip.classList.toggle('missing-key', !meta.isReady);
      chip.title = meta.tooltip;
    }
  }

  function updateAutoModeUI(mode) {
    const norm = ['off', 'them', 'both'].includes(mode) ? mode : 'off';
    const prevSplit = autoSplitActive;
    autoSplitActive = isAutoSplitEnabled(norm);
    if (!autoSplitActive) autoComposerExpanded = false;
    if (settings) {
      settings.localGigaam = { ...(settings.localGigaam || {}), autoMode: norm };
    }
    const chip = $('#auto-mode-chip');
    const label = $('#auto-mode-label');
    if (chip && label) {
      chip.classList.remove('on', 'on-both');
      if (norm === 'them') {
        chip.classList.add('on');
        label.textContent = 'Авто: Собес.';
      } else if (norm === 'both') {
        chip.classList.add('on-both');
        label.textContent = 'Авто: Оба';
      } else {
        label.textContent = 'Авто: Выкл';
      }
    }
    document.querySelectorAll('#auto-mode-seg .s-seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.autoMode === norm);
    });

    syncCompactBarState();
    if (autoSplitActive && !prevSplit) {
      seedSlotsFromRecentCards();
    } else if (!autoSplitActive && prevSplit) {
      renderSplitSlots();
      const targetId = activeCardId || cardOrder[cardOrder.length - 1];
      if (targetId && cards.has(targetId)) selectCard(targetId);
      else showHotkeyHelp();
    } else {
      renderSplitSlots();
    }
  }

  async function setAutoMode(mode, silent = false) {
    const res = await cue.setAutoMode(mode);
    const applied = (res && res.autoMode) || mode;
    updateAutoModeUI(applied);
    if (!cards.size) showHotkeyHelp();
    if (!silent) {
      const names = { off: 'Выкл', them: 'Только собеседник', both: 'Оба канала' };
      showToast('Авто-режим: ' + (names[applied] || applied), 2000);
    }
  }

  const autoChip = $('#auto-mode-chip');
  if (autoChip) {
    autoChip.addEventListener('click', () => {
      const cur = (settings && settings.localGigaam && settings.localGigaam.autoMode) || 'off';
      const order = ['off', 'them', 'both'];
      const next = order[(order.indexOf(cur) + 1) % order.length];
      void setAutoMode(next);
    });
  }

  document.querySelectorAll('#auto-mode-seg .s-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      void setAutoMode(btn.dataset.autoMode || 'off');
    });
  });

  cue.on('auto:mode', ({ autoMode }) => updateAutoModeUI(autoMode));

  // ---- actions & composer ------------------------------------------------
  function runMode(mode, text) {
    const isAudioMode = mode === 'recentAudio' || mode === 'leetcode';
    if (isAudioMode && busy) return;
    if (mode === 'assist' && settings?.sttProvider === 'gigaam') mode = 'recentAudio';
    if (isAudioMode) setBusy(true);
    cue.ask({ mode, text: text || '', cardId: mode === 'ask' ? activeCardId : undefined });
  }

  document.querySelectorAll('.act, #auto-compact-bar .ac-btn[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => runMode(btn.dataset.mode, ''));
  });

  const expandComposerBtn = $('#auto-expand-composer-btn');
  if (expandComposerBtn) {
    expandComposerBtn.addEventListener('click', () => {
      autoComposerExpanded = true;
      syncCompactBarState();
      if (input) input.focus();
    });
  }
  if (autoCollapseComposerBtn) {
    autoCollapseComposerBtn.addEventListener('click', () => {
      autoComposerExpanded = false;
      syncCompactBarState();
    });
  }
  const acHistoryBtn = $('#ac-history-btn');
  if (acHistoryBtn) {
    acHistoryBtn.addEventListener('click', () => (sidebarOpen ? hideSidebar() : showSidebar()));
  }
  const acSettingsBtn = $('#ac-settings-btn');
  if (acSettingsBtn) {
    acSettingsBtn.addEventListener('click', () => { void openSettings('keys'); });
  }

  for (let i = 0; i < 2; i++) {
    const slotEl = slotEls[i];
    if (!slotEl) continue;
    const headEl = slotEl.querySelector('.auto-slot-head');
    const closeEl = slotEl.querySelector('.auto-slot-close');
    if (headEl) {
      headEl.addEventListener('click', () => {
        const cid = slotCards[i];
        if (cid && cards.has(cid)) {
          activeCardId = cid;
          renderSplitSlots();
        }
      });
    }
    if (closeEl) {
      closeEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const cid = slotCards[i];
        if (cid) closeCard(cid);
      });
    }
  }

  function syncPlaceholder() {
    if (!placeholder || !input) return;
    placeholder.classList.toggle('hidden', input.value.length > 0 || document.activeElement === input);
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  }

  function updateSendButtonState() {
    const sendBtn = $('#send-btn');
    if (!sendBtn || !input) return;
    const hasText = input.value.trim().length > 0;
    sendBtn.classList.toggle('has-text', hasText);
  }

  function send() {
    const text = (input.value || '').trim();
    if (!text) {
      runMode('recentAudio', '');
      return;
    }
    input.value = '';
    syncPlaceholder();
    updateSendButtonState();
    if (autoSplitActive && autoComposerExpanded) {
      autoComposerExpanded = false;
      syncCompactBarState();
    }
    runMode('ask', text);
  }

  $('#send-btn').addEventListener('click', send);
  input.addEventListener('input', () => {
    syncPlaceholder();
    updateSendButtonState();
  });
  input.addEventListener('focus', () => {
    composer.classList.add('focused');
    if (placeholder) placeholder.classList.add('hidden');
  });
  input.addEventListener('blur', () => {
    composer.classList.remove('focused');
    syncPlaceholder();
  });
  $('#input-area').addEventListener('click', () => input.focus());

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (input.value.trim()) {
        e.preventDefault();
        input.value = '';
        syncPlaceholder();
        updateSendButtonState();
        return;
      }
      if (autoSplitActive && autoComposerExpanded) {
        e.preventDefault();
        autoComposerExpanded = false;
        syncCompactBarState();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      send();
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && !e.repeat && e.isTrusted) {
      e.preventDefault();
      runMode('recentAudio', '');
    }
  });

  // ---- top toolbar controls ----------------------------------------------
  function toggleHide() {
    const collapsed = $('#panel').classList.toggle('collapsed');
    $('#hide-btn').classList.toggle('collapsed', collapsed);
  }
  $('#hide-btn').addEventListener('click', toggleHide);
  cue.on('hide:toggle', toggleHide);

  $('#quit-btn').addEventListener('click', () => cue.quit());
  $('#context-pill').addEventListener('click', () => openSettings('cheatsheet'));
  $('#model-chip').addEventListener('click', () => openSettings('keys'));

  async function toggleListening() {
    const turningOn = !$('#stop-btn').classList.contains('active');
    if (turningOn) {
      try { await startSystemAudio(); } catch (_) {}
    }
    const active = await cue.captureToggle();
    if (turningOn && !active) stopSystemAudio();
  }

  async function autoStartCapture() {
    if ($('#stop-btn').classList.contains('active')) return;
    try { await startSystemAudio(); } catch (_) {}
    const active = await cue.captureStart();
    if (!active) stopSystemAudio();
  }

  window.__cueToggleListening = toggleListening;
  window.__cueAutoStartCapture = autoStartCapture;

  $('#stop-btn').addEventListener('click', toggleListening);
  cue.on('listening:toggle', toggleListening);

  // ---- capture: mic (AudioWorklet) ---------------------------------------
  const audioInputState = { mic: false, system: false };
  const channelSpeaking = { you: false, them: false };
  let audioCtx = null, micStream = null, micWorklet = null, micSink = null;
  async function startMic() {
    if (micStream) return;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 16000
        }
      });
      const [track] = micStream.getAudioTracks();
      if (!track) {
        micStream.getTracks().forEach((t) => t.stop());
        micStream = null;
        audioInputState.mic = false;
        refreshReadyStatusLabel();
        showStatus('Не найден рабочий микрофон. Проверь системные настройки звука.');
        return;
      }
      track.addEventListener('ended', () => {
        cue.log('mic track ended');
        audioInputState.mic = false;
        stopMic();
        refreshReadyStatusLabel();
      }, { once: true });
      cue.log('mic stream started: track=' + (track.label || 'default') + ' muted=' + track.muted);
      audioCtx = new AudioContext({ sampleRate: 16000 });
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }

      try {
        await audioCtx.audioWorklet.addModule('audio-worklet-processor.js');
        const source = audioCtx.createMediaStreamSource(micStream);
        micWorklet = new AudioWorkletNode(audioCtx, 'cue-audio-processor');
        micSink = audioCtx.createGain();
        micSink.gain.value = 0;
        micWorklet.port.onmessage = (e) => {
          if (e.data?.type === 'flushed') { audioPartFlushed(e.data.id, 'you'); return; }
          cue.micPcm(e.data);
        };
        source.connect(micWorklet);
        micWorklet.connect(micSink);
        micSink.connect(audioCtx.destination);
      } catch (workletErr) {
        cue.log('AudioWorklet failed, using ScriptProcessor: ' + workletErr.message);
        const micNode = audioCtx.createMediaStreamSource(micStream);
        const micProc = audioCtx.createScriptProcessor(512, 1, 1);
        const sink = audioCtx.createGain();
        sink.gain.value = 0;
        micNode.connect(micProc);
        micProc.connect(sink);
        sink.connect(audioCtx.destination);
        micProc.onaudioprocess = (e) => {
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) {
            const s = Math.max(-1, Math.min(1, f[i]));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          cue.micPcm(out.buffer);
        };
        micWorklet = { _legacy: true, proc: micProc, node: micNode, sink };
      }
      audioInputState.mic = true;
      refreshReadyStatusLabel();
    } catch (err) {
      audioInputState.mic = false;
      refreshReadyStatusLabel();
      const name = err && err.name;
      cue.log('mic error: ' + name + ' — ' + (err && err.message));
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        showStatus('Микрофон не найден. Подключи микрофон и нажми Запись.');
      } else if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        showMicPermissionBanner();
      } else {
        showStatus(isMac
          ? 'Не удалось запустить микрофон. Проверь разрешения macOS.'
          : 'Не удалось запустить микрофон. Проверь доступ к микрофону в Параметрах Windows.');
      }
    }
  }

  function stopMic() {
    audioInputState.mic = false;
    if (micWorklet) {
      if (micWorklet._legacy) {
        micWorklet.proc.disconnect();
        micWorklet.proc.onaudioprocess = null;
        micWorklet.node.disconnect();
        micWorklet.sink.disconnect();
      } else {
        micWorklet.disconnect();
      }
      micWorklet = null;
    }
    if (micSink) { try { micSink.disconnect(); } catch (_) {} micSink = null; }
    if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
  }

  // ---- capture: system/meeting audio (getDisplayMedia loopback) ----------
  let sysStream = null, sysCtx = null, sysWorklet = null, sysSink = null, sysStarting = false;
  async function startSystemAudio() {
    if (sysStream) return true;
    if (sysStarting) return false;
    sysStarting = true;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      cue.log('system audio unavailable: getDisplayMedia not supported');
      audioInputState.system = false;
      refreshReadyStatusLabel();
      sysStarting = false;
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      });

      stream.getVideoTracks().forEach((t) => t.stop());
      const tracks = stream.getAudioTracks();
      if (!tracks.length) {
        cue.log('system audio: no loopback track on this platform');
        stream.getTracks().forEach((t) => t.stop());
        audioInputState.system = false;
        refreshReadyStatusLabel();
        showStatus(isMac
          ? 'Системный звук (наушники) не захвачен — проверь macOS 14.4+ и «Запись экрана». Микрофон работает.'
          : 'Системный звук не обнаружен — проверь устройство воспроизведения.');
        return false;
      }
      tracks[0].addEventListener('ended', () => {
        cue.log('system audio track ended');
        audioInputState.system = false;
        stopSystemAudio();
        refreshReadyStatusLabel();
      }, { once: true });
      sysStream = stream;
      sysCtx = new AudioContext({ sampleRate: 16000 });
      if (sysCtx.state === 'suspended') {
        await sysCtx.resume().catch(() => {});
      }

      try {
        await sysCtx.audioWorklet.addModule('audio-worklet-processor.js');
        const source = sysCtx.createMediaStreamSource(new MediaStream(tracks));
        sysWorklet = new AudioWorkletNode(sysCtx, 'cue-audio-processor');
        sysSink = sysCtx.createGain();
        sysSink.gain.value = 0;
        sysWorklet.port.onmessage = (e) => {
          if (e.data?.type === 'flushed') { audioPartFlushed(e.data.id, 'them'); return; }
          cue.systemPcm(e.data);
        };
        source.connect(sysWorklet);
        sysWorklet.connect(sysSink);
        sysSink.connect(sysCtx.destination);
      } catch (workletErr) {
        cue.log('system audio AudioWorklet failed, using ScriptProcessor: ' + workletErr.message);
        const sysNode = sysCtx.createMediaStreamSource(new MediaStream(tracks));
        const sysProc = sysCtx.createScriptProcessor(512, 1, 1);
        const sink = sysCtx.createGain();
        sink.gain.value = 0;
        sysNode.connect(sysProc);
        sysProc.connect(sink);
        sink.connect(sysCtx.destination);
        sysProc.onaudioprocess = (e) => {
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) {
            const s = Math.max(-1, Math.min(1, f[i]));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          cue.systemPcm(out.buffer);
        };
        sysWorklet = { _legacy: true, proc: sysProc, node: sysNode, sink };
      }
      audioInputState.system = true;
      cue.log('system audio started: label=' + (tracks[0].label || 'loopback') + ' muted=' + tracks[0].muted + ' ctx=' + sysCtx.state);
      refreshReadyStatusLabel();
      return true;
    } catch (err) {
      audioInputState.system = false;
      refreshReadyStatusLabel();
      cue.log('system audio error: ' + (err && err.message ? err.message : String(err)));
      showStatus(isMac
        ? 'Системный звук недоступен: разреши «Запись экрана» в Настройках macOS и перезапусти Cue.'
        : 'Системный звук недоступен: проверь устройство воспроизведения Windows.');
      return false;
    } finally {
      sysStarting = false;
    }
  }

  function stopSystemAudio() {
    audioInputState.system = false;
    if (sysWorklet) {
      if (sysWorklet._legacy) {
        sysWorklet.proc.disconnect();
        sysWorklet.proc.onaudioprocess = null;
        sysWorklet.node.disconnect();
        sysWorklet.sink.disconnect();
      } else {
        sysWorklet.disconnect();
      }
      sysWorklet = null;
    }
    if (sysSink) { try { sysSink.disconnect(); } catch (_) {} sysSink = null; }
    if (sysCtx) { sysCtx.close().catch(() => {}); sysCtx = null; }
    if (sysStream) { sysStream.getTracks().forEach((t) => t.stop()); sysStream = null; }
  }

  const audioFlushParts = new Map();
  function audioPartFlushed(id, channel) {
    const parts = audioFlushParts.get(id);
    if (!parts) return;
    parts.delete(channel);
    if (!parts.size) { audioFlushParts.delete(id); cue.audioFlushed(id); }
  }
  cue.on('audio:flush', ({ id }) => {
    const worklets = [['them', sysWorklet], ['you', micWorklet]].filter(([, node]) => node && !node._legacy);
    if (!worklets.length) { cue.audioFlushed(id); return; }
    audioFlushParts.set(id, new Set(worklets.map(([channel]) => channel)));
    setTimeout(() => audioFlushParts.delete(id), 1600);
    for (const [, node] of worklets) node.port.postMessage({ type: 'flush', id });
  });

  // ---- live indicator & STT status ---------------------------------------
  let sttState = 'loading';
  function setLiveDotState(dotState) {
    const dot = document.getElementById('live-dot');
    const listenLabel = document.getElementById('listen-label');
    if (dot) {
      dot.classList.remove('off', 'idle', 'speaking', 'transcribing');
      dot.classList.add(dotState);
    }
    if (listenLabel) {
      const texts = {
        off: 'Запись выкл',
        idle: 'Слушаю',
        speaking: 'Речь…',
        transcribing: 'GigaAM…'
      };
      listenLabel.textContent = texts[dotState] || 'Слушаю';
    }
  }

  function updateSttLabel(text, stateClass) {
    const label = document.getElementById('stt-status');
    if (!label) return;
    label.textContent = text;
    label.className = 'stt-status stt-' + stateClass;
  }

  // ---- transcript history sidebar ----------------------------------------
  let sidebarOpen = false;
  const tsLastRow = { you: null, them: null };
  const tsInterimRow = { you: null, them: null };
  const tsRowTimer = { you: null, them: null };
  const TS_SENTENCE_GAP_MS = 10000;

  function showSidebar() {
    const sidebar = document.getElementById('transcript-sidebar');
    const historyBtn = document.getElementById('history-btn');
    const panelWrap = document.getElementById('panel-wrap');
    if (sidebar) sidebar.classList.remove('hidden');
    if (historyBtn) historyBtn.classList.add('active');
    if (panelWrap) panelWrap.classList.add('sidebar-open');
    sidebarOpen = true;
    const list = document.getElementById('ts-list');
    if (list) requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
  }

  function hideSidebar() {
    const sidebar = document.getElementById('transcript-sidebar');
    const historyBtn = document.getElementById('history-btn');
    const panelWrap = document.getElementById('panel-wrap');
    if (sidebar) sidebar.classList.add('hidden');
    if (historyBtn) historyBtn.classList.remove('active');
    if (panelWrap) panelWrap.classList.remove('sidebar-open');
    sidebarOpen = false;
  }

  const historyBtn = document.getElementById('history-btn');
  if (historyBtn) historyBtn.addEventListener('click', () => (sidebarOpen ? hideSidebar() : showSidebar()));
  const closeSidebarBtn = document.getElementById('close-sidebar-btn');
  if (closeSidebarBtn) closeSidebarBtn.addEventListener('click', hideSidebar);

  function updateTranscriptInterim(channel, text) {
    const list = document.getElementById('ts-list');
    if (!list) return;
    const ph = list.querySelector('.ts-placeholder');
    if (ph) ph.remove();

    let row = tsInterimRow[channel];
    if (!row || !row.isConnected) {
      row = document.createElement('div');
      row.className = 'ts-turn ts-' + channel + ' ts-interim';
      const chLabel = document.createElement('span');
      chLabel.className = 'ts-channel';
      chLabel.textContent = channel === 'them' ? 'Собеседник' : 'Я';
      const txt = document.createElement('span');
      txt.className = 'ts-text';
      row.append(chLabel, txt);
      list.appendChild(row);
      tsInterimRow[channel] = row;
    } else if (list.lastElementChild !== row) {
      list.appendChild(row);
    }
    const txtEl = row.querySelector('.ts-text');
    if (txtEl) txtEl.textContent = text;
    list.scrollTop = list.scrollHeight;
  }

  function appendTranscriptHistoryTurn(channel, text) {
    const list = document.getElementById('ts-list');
    if (!list) return;
    const ph = list.querySelector('.ts-placeholder');
    if (ph) ph.remove();

    if (tsInterimRow[channel]) {
      tsInterimRow[channel].remove();
      tsInterimRow[channel] = null;
    }

    const existingRow = tsLastRow[channel];
    if (existingRow && existingRow.isConnected) {
      const txt = existingRow.querySelector('.ts-text');
      if (txt) txt.textContent = txt.textContent ? txt.textContent + ' ' + text : text;
    } else {
      const row = document.createElement('div');
      row.className = 'ts-turn ts-' + channel;
      const chLabel = document.createElement('span');
      chLabel.className = 'ts-channel';
      chLabel.textContent = channel === 'them' ? 'Собеседник' : 'Я';
      const txt = document.createElement('span');
      txt.className = 'ts-text';
      txt.textContent = text;
      row.append(chLabel, txt);
      list.appendChild(row);
      tsLastRow[channel] = row;
    }

    clearTimeout(tsRowTimer[channel]);
    tsRowTimer[channel] = setTimeout(() => { tsLastRow[channel] = null; }, TS_SENTENCE_GAP_MS);
    const other = channel === 'you' ? 'them' : 'you';
    clearTimeout(tsRowTimer[other]);
    tsLastRow[other] = null;
    list.scrollTop = list.scrollHeight;
  }

  function clearTranscriptSidebar() {
    const list = document.getElementById('ts-list');
    if (list) list.innerHTML = '<div class="ts-placeholder">Здесь появится распознанная речь во время записи.</div>';
    tsLastRow.you = null;
    tsLastRow.them = null;
    tsInterimRow.you = null;
    tsInterimRow.them = null;
    clearTimeout(tsRowTimer.you);
    clearTimeout(tsRowTimer.them);
  }

  const clearTranscriptBtn = document.getElementById('clear-transcript-btn');
  if (clearTranscriptBtn) {
    clearTranscriptBtn.addEventListener('click', async () => {
      await cue.clearTranscript();
      clearTranscriptSidebar();
      showHotkeyHelp();
      showToast('История и буфер речи очищены', 2000);
    });
  }

  // ---- events from main --------------------------------------------------
  cue.on('capture:state', ({ active }) => {
    channelSpeaking.you = false;
    channelSpeaking.them = false;
    setLiveDotState(active ? 'idle' : 'off');
    $('#stop-btn').classList.toggle('active', active);
    composer.classList.toggle('listening', active);
    if (historyBtn) historyBtn.classList.toggle('listening', active);
    if (active) {
      startMic();
    } else {
      stopMic();
      stopSystemAudio();
      sttState = 'disconnected';
      updateSttLabel(`Запись на паузе · ${HOTKEYS.rec}`, 'disconnected');
    }
  });

  const engineLabel = isMac ? 'GigaAM v4 MLX' : 'GigaAM v4 CUDA';

  function refreshReadyStatusLabel() {
    if (sttState !== 'local') return;
    let sourcesTag = '';
    if (audioInputState.mic && audioInputState.system) sourcesTag = ' · мик + система';
    else if (audioInputState.mic) sourcesTag = ' · только мик';
    else if (audioInputState.system) sourcesTag = ' · только система';
    updateSttLabel(`${engineLabel}${sourcesTag} · ${HOTKEYS.audio}`, 'local');
  }

  cue.on('stt:status', ({ status, message }) => {
    cue.log(`[stt] ${status} ${message || ''}`);
    if (status === 'loading') {
      sttState = 'loading';
      $('#stop-btn').classList.add('active');
      setLiveDotState('transcribing');
      updateSttLabel(message || `Загружаю ${engineLabel}…`, 'loading');
      return;
    }
    if (status === 'ready') {
      sttState = 'local';
      setLiveDotState((channelSpeaking.you || channelSpeaking.them) ? 'speaking' : 'idle');
      refreshReadyStatusLabel();
      return;
    }
    if (status === 'transcribing') {
      sttState = 'loading';
      setLiveDotState('transcribing');
      updateSttLabel(`Распознаю речь (${engineLabel})…`, 'loading');
      return;
    }
    if (status === 'stopping') {
      sttState = 'stopping';
      setLiveDotState('transcribing');
      updateSttLabel('Останавливаю модель…', 'stopping');
      return;
    }
    if (status === 'off' || status === 'error') {
      sttState = status === 'error' ? 'error' : 'disconnected';
      channelSpeaking.you = false;
      channelSpeaking.them = false;
      $('#stop-btn').classList.remove('active');
      setLiveDotState('off');
      updateSttLabel(status === 'error' ? `Ошибка ${engineLabel}` : `Запись выкл · ${HOTKEYS.rec}`, sttState);
    }
  });

  cue.on('vad:state', ({ channel, speaking }) => {
    if (channel === 'you' || channel === 'them') channelSpeaking[channel] = !!speaking;
    if (sttState === 'loading' || sttState === 'stopping') return;
    setLiveDotState((channelSpeaking.you || channelSpeaking.them) ? 'speaking' : 'idle');
  });

  cue.on('stt:interim', ({ channel, text }) => {
    const clean = (text || '').trim();
    if (!clean || clean.length < 2 || /^[?!.,;:\-…]+$/.test(clean)) return;
    if (channel === 'you' || channel === 'them') updateTranscriptInterim(channel, clean);
  });

  function summarizeUserBubble(rawBubble) {
    const text = String(rawBubble || '').trim();
    if (!text) return '';
    const themMatch = /(?:^|\n)Собеседник(?:\s*\([^)]*\))?:\s*\n?([\s\S]+)$/i.exec(text);
    if (themMatch) {
      return 'Собеседник: ' + themMatch[1].replace(/\s+/g, ' ').trim();
    }
    const autoPrefixMatch = /^Авто\s*\([^)]+\):\s*\n?([\s\S]+)$/i.exec(text);
    if (autoPrefixMatch) {
      return autoPrefixMatch[1].replace(/\s+/g, ' ').trim();
    }
    return text.replace(/^(?:Я\s*\(микрофон\)|Собеседник\s*\(наушники\)):\s*/i, '').replace(/\s+/g, ' ').trim();
  }

  cue.on('llm:start', ({ cardId, turnId, title, userBubble, small, source, isAuto, focusPolicy }) => {
    const id = cardId || `q-${cardOrder.length + 1}`;
    const tid = turnId || `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const card = ensureCard({ cardId: id, title, isAuto: !!isAuto, focusPolicy: focusPolicy || 'focus' });

    const groups = card.paneEl.querySelectorAll('.response-group');
    if (groups.length >= MAX_RESPONSES && groups[0]) groups[0].remove();

    const timeLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const group = document.createElement('div');
    group.className = 'response-group';
    const sep = document.createElement('div');
    sep.className = 'response-sep';
    sep.textContent = timeLabel;
    group.appendChild(sep);

    if (userBubble) {
      const fullText = source === 'recent-audio' ? 'Распознано и отправлено:\n' + userBubble : userBubble;
      const strip = document.createElement('button');
      strip.type = 'button';
      strip.className = 'auto-q-strip';
      strip.title = fullText;
      strip.setAttribute('aria-expanded', 'false');
      const qSpan = document.createElement('span');
      qSpan.className = 'auto-q-text';
      qSpan.textContent = summarizeUserBubble(userBubble);
      const tSpan = document.createElement('span');
      tSpan.className = 'auto-q-time';
      tSpan.textContent = timeLabel;
      strip.append(qSpan, tSpan);
      strip.addEventListener('click', () => {
        const expanded = group.classList.toggle('expanded-q');
        strip.setAttribute('aria-expanded', String(expanded));
      });
      group.appendChild(strip);

      const b = document.createElement('div');
      b.className = 'user-bubble';
      b.textContent = fullText;
      group.appendChild(b);
    }

    const aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    aiEl.dataset.raw = '';
    const caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(caretEl);
    group.appendChild(aiEl);
    card.paneEl.appendChild(group);

    card.turns.set(tid, { turnId: tid, aiEl, caretEl, finished: false });
    card.latestTurnId = tid;
    card.streamingCount = (card.streamingCount || 0) + 1;
    card.lastActivityAt = Date.now();
    if (!autoSplitActive && card.cardId !== activeCardId) card.unread = true;
    updateCardTabVisual(card);
    if (autoSplitActive) renderSplitSlots();
    const scroller = getCardScrollContainer(card);
    if (scroller) revealAnswerStart(aiEl, scroller);
    refreshBusyFromCards();
  });

  cue.on('llm:token', ({ cardId, turnId, text }) => appendToken(cardId, turnId, text));
  cue.on('llm:done', ({ cardId, turnId } = {}) => finalizeCardAi(cardId, turnId));
  cue.on('llm:error', ({ cardId, turnId, message }) => {
    const id = cardId || activeCardId || cardOrder[cardOrder.length - 1] || 'q-err';
    const card = cards.get(id) || ensureCard({ cardId: id, title: 'Ошибка', isAuto: false, focusPolicy: 'focus' });
    const tObj = resolveTurn(card, turnId) || startCardAi(card, turnId, true);
    if (!card.turns.has(tObj.turnId)) card.turns.set(tObj.turnId, tObj);
    if (tObj.aiEl) tObj.aiEl.dataset.raw = 'Ошибка: ' + message;
    finalizeCardAi(card.cardId, tObj.turnId);
    showStatus(message);
  });

  cue.on('transcript', ({ channel, text }) => {
    if (!text || text.trim().length < 2 || /^[?!.,;:\-…]+$/.test(text.trim())) return;
    appendTranscriptHistoryTurn(channel, text.trim());
  });

  cue.on('status', ({ message }) => {
    cue.log('[status] ' + message);
    showStatus(message);
  });

  // ---- microphone permission banner --------------------------------------
  function showMicPermissionBanner() {
    let banner = document.getElementById('mic-perm-banner');
    if (banner) { banner.classList.add('show'); return; }
    banner = document.createElement('div');
    banner.id = 'mic-perm-banner';
    banner.className = 'show';
    banner.innerHTML =
      '<div class="mic-perm-text">' +
        '<strong>Нужен доступ к микрофону</strong><br>' +
        (isMac
          ? 'Разреши микрофон для Cue / Terminal в Системных настройках macOS и нажми «Запись».'
          : 'Разреши доступ к микрофону в Параметрах конфиденциальности Windows и нажми «Запись».') +
      '</div>' +
      '<div class="mic-perm-actions"></div>';
    const actions = banner.querySelector('.mic-perm-actions');
    if (isMac) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.textContent = 'Открыть Настройки';
      openBtn.addEventListener('click', () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'));
      actions.appendChild(openBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.textContent = 'Скрыть';
    dismissBtn.className = 'dismiss';
    dismissBtn.addEventListener('click', () => banner.classList.remove('show'));
    actions.appendChild(dismissBtn);
    const panelMain = document.getElementById('panel-main');
    const actionRow = document.getElementById('action-row');
    if (panelMain && actionRow) panelMain.insertBefore(banner, actionRow);
  }

  // ---- settings & live cheatsheet ----------------------------------------
  const scrim = $('#settings-scrim');

  function activateSettingsTab(tabName) {
    document.querySelectorAll('.s-tab').forEach((t) => {
      const on = t.dataset.tab === tabName;
      t.classList.toggle('on', on);
      t.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('.s-tab-pane').forEach((p) => {
      p.classList.toggle('hidden', p.dataset.pane !== tabName);
    });
  }

  function updateAiRulesCounter() {
    const el = $('#ai-rules');
    const counter = $('#ai-rules-count');
    if (!el || !counter) return;
    const n = el.value.length;
    counter.textContent = String(n);
    counter.classList.toggle('over', n >= 2000);
    counter.parentElement.classList.toggle('s-counter-warn', n >= 1900);
  }
  const aiRulesEl = $('#ai-rules');
  if (aiRulesEl) aiRulesEl.addEventListener('input', updateAiRulesCounter);

  const cheatsheetEditor = $('#cheatsheet-editor');
  if (cheatsheetEditor) {
    cheatsheetEditor.addEventListener('input', () => { cheatsheetDirty = true; });
  }

  async function refreshCheatsheetState() {
    cheatsheetState = await cue.cheatsheetGet();
    if (cheatsheetEditor) {
      cheatsheetEditor.value = cheatsheetState.content || '';
      cheatsheetDirty = false;
    }
    updateContextBadge();
  }

  async function applyLiveCheatsheet(textOverride) {
    const nextText = typeof textOverride === 'string'
      ? textOverride
      : (cheatsheetEditor ? cheatsheetEditor.value : '');
    cheatsheetState = await cue.cheatsheetSet(nextText);
    cheatsheetDirty = false;
    if (cheatsheetEditor && typeof textOverride === 'string') {
      cheatsheetEditor.value = nextText;
    }
    updateContextBadge();
  }

  let draftProvider = 'gemini';
  const PRESET_DEFAULT_MODELS = new Set([
    '',
    'gpt-4o-mini',
    'openai/gpt-4o-mini',
    'deepseek-chat',
    'llama-3.3-70b-versatile',
    'qwen2.5:14b',
  ]);

  function syncOpenAiPresetHighlight() {
    const currentUrl = ($('#openai-base-url')?.value || '').trim().replace(/\/+$/, '').toLowerCase();
    document.querySelectorAll('#provider-openai-fields .s-preset-btn').forEach((btn) => {
      const presetUrl = (btn.dataset.url || '').replace(/\/+$/, '').toLowerCase();
      btn.classList.toggle('active', !!currentUrl && currentUrl === presetUrl);
    });
  }

  function refreshKeysStatus() {
    const statusEl = $('#s-status');
    if (!statusEl) return;
    if (draftProvider === 'openai') {
      const baseUrl = ($('#openai-base-url')?.value || '').trim() || 'https://api.openai.com/v1';
      const parsed = parseHttpUrl(baseUrl);
      const key = ($('#key-openai')?.value || '').trim();
      const model = ($('#model-openai')?.value || '').trim() || 'gpt-4o-mini';
      if (!parsed) {
        statusEl.textContent = 'Укажи корректный Base URL (начинается с http:// или https://)';
        return;
      }
      const local = isLocalUrl(baseUrl);
      if (!key && !local) {
        statusEl.textContent = `Укажи API ключ для ${parsed.host} (или используй локальный http://localhost:…/v1)`;
        return;
      }
      statusEl.textContent = `Готово · OpenAI API (${model} · ${parsed.host})`;
      return;
    }

    const hasKey = !!($('#key-gemini')?.value || '').trim();
    const model = ($('#model-gemini')?.value || '').trim() || 'gemini-3.5-flash-lite';
    statusEl.textContent = hasKey
      ? `Готово · Gemini (${model})`
      : 'Укажи Gemini API ключ из aistudio.google.com/apikey';
  }

  function applyProviderFormVisibility(provider) {
    draftProvider = provider === 'openai' ? 'openai' : 'gemini';
    document.querySelectorAll('#provider-seg .s-seg-btn').forEach((btn) => {
      const on = btn.dataset.provider === draftProvider;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-checked', String(on));
    });
    const gemFields = $('#provider-gemini-fields');
    const oaiFields = $('#provider-openai-fields');
    if (gemFields) gemFields.classList.toggle('hidden', draftProvider !== 'gemini');
    if (oaiFields) oaiFields.classList.toggle('hidden', draftProvider !== 'openai');
    syncOpenAiPresetHighlight();
    refreshKeysStatus();
  }

  function fillSettings() {
    if (!settings) return;
    $('#key-gemini').value = (settings.apiKeys && settings.apiKeys.gemini) || '';
    const mg = (settings.models && settings.models.gemini) || { fast: 'gemini-3.5-flash-lite' };
    $('#model-gemini').value = mg.fast || 'gemini-3.5-flash-lite';

    $('#openai-base-url').value = settings.openaiBaseUrl || 'https://api.openai.com/v1';
    $('#openai-base-url').removeAttribute('aria-invalid');
    $('#key-openai').value = (settings.apiKeys && settings.apiKeys.openai) || '';
    const mo = (settings.models && settings.models.openai) || { fast: 'gpt-4o-mini' };
    $('#model-openai').value = mo.fast || 'gpt-4o-mini';

    $('#gigaam-python').value = (settings.localGigaam && settings.localGigaam.pythonPath) || '';
    $('#ai-rules').value = settings.aiRules || '';
    updateAiRulesCounter();
    const autoMode = (settings.localGigaam && settings.localGigaam.autoMode) || 'off';
    updateAutoModeUI(autoMode);
    applyProviderFormVisibility(settings.provider || 'gemini');
  }

  async function saveSettings() {
    if (!settings) return true;
    const geminiKey = $('#key-gemini').value.trim();
    const geminiModel = $('#model-gemini').value.trim() || 'gemini-3.5-flash-lite';
    const openaiBaseUrl = $('#openai-base-url').value.trim() || 'https://api.openai.com/v1';
    const openaiKey = $('#key-openai').value.trim();
    const openaiModel = $('#model-openai').value.trim() || 'gpt-4o-mini';
    const pyPath = $('#gigaam-python').value.trim();
    const aiRules = $('#ai-rules').value.trim();

    settings.provider = draftProvider === 'openai' ? 'openai' : 'gemini';
    settings.sttProvider = 'gigaam';
    settings.openaiBaseUrl = openaiBaseUrl;
    settings.apiKeys = { ...(settings.apiKeys || {}), gemini: geminiKey, openai: openaiKey };
    settings.models = {
      ...(settings.models || {}),
      gemini: { fast: geminiModel, smart: geminiModel },
      openai: { fast: openaiModel, smart: openaiModel },
    };
    settings.localGigaam = { ...(settings.localGigaam || {}), pythonPath: pyPath };
    settings.aiRules = aiRules;

    settings = await cue.settingsSet(settings);
    if (cheatsheetDirty) await applyLiveCheatsheet();
    updateModelBadge();
    if (!cards.size) showHotkeyHelp();
    else if (autoSplitActive) renderSplitSlots();
    fillSettings();
    return true;
  }

  async function openSettings(tabName = 'keys') {
    fillSettings();
    await refreshCheatsheetState();
    activateSettingsTab(tabName);
    scrim.classList.remove('hidden');
    setIgnore(false);
  }

  async function closeSettings() {
    await saveSettings();
    scrim.classList.add('hidden');
  }

  $('#more-btn').addEventListener('click', () => { void openSettings('keys'); });
  $('#s-close').addEventListener('click', () => { void closeSettings(); });
  scrim.addEventListener('click', (e) => { if (e.target === scrim) void closeSettings(); });

  document.querySelectorAll('.s-tab').forEach((tab) => {
    tab.addEventListener('click', async () => {
      if (tab.classList.contains('on')) return;
      await saveSettings();
      activateSettingsTab(tab.dataset.tab);
    });
  });

  document.querySelectorAll('#provider-seg .s-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyProviderFormVisibility(btn.dataset.provider);
    });
  });

  document.querySelectorAll('#provider-openai-fields .s-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const urlInput = $('#openai-base-url');
      const modelInput = $('#model-openai');
      if (urlInput && btn.dataset.url) {
        urlInput.value = btn.dataset.url;
        urlInput.removeAttribute('aria-invalid');
      }
      if (modelInput && btn.dataset.model) {
        const curModel = modelInput.value.trim();
        if (PRESET_DEFAULT_MODELS.has(curModel)) {
          modelInput.value = btn.dataset.model;
        }
      }
      syncOpenAiPresetHighlight();
      refreshKeysStatus();
    });
  });

  const openAiUrlInput = $('#openai-base-url');
  if (openAiUrlInput) {
    openAiUrlInput.addEventListener('input', () => {
      openAiUrlInput.removeAttribute('aria-invalid');
      syncOpenAiPresetHighlight();
      refreshKeysStatus();
    });
    openAiUrlInput.addEventListener('blur', () => {
      const val = openAiUrlInput.value.trim();
      if (val && !parseHttpUrl(val)) openAiUrlInput.setAttribute('aria-invalid', 'true');
      else openAiUrlInput.removeAttribute('aria-invalid');
      refreshKeysStatus();
    });
  }

  ['#key-gemini', '#model-gemini', '#key-openai', '#model-openai'].forEach((sel) => {
    const el = $(sel);
    if (el) el.addEventListener('input', refreshKeysStatus);
  });

  function wirePasswordToggle(btnSel, inputSel) {
    const btn = $(btnSel);
    if (!btn) return;
    btn.addEventListener('click', () => {
      const inp = $(inputSel);
      if (!inp) return;
      const reveal = inp.type === 'password';
      inp.type = reveal ? 'text' : 'password';
      btn.textContent = reveal ? 'Скрыть' : 'Показать';
      btn.setAttribute('aria-pressed', String(reveal));
    });
  }
  wirePasswordToggle('#toggle-key-vis', '#key-gemini');
  wirePasswordToggle('#toggle-openai-key-vis', '#key-openai');

  const csPasteBtn = $('#cs-paste-btn');
  if (csPasteBtn) {
    csPasteBtn.addEventListener('click', async () => {
      try {
        const clip = await navigator.clipboard.readText();
        await applyLiveCheatsheet(clip);
        showToast(cheatsheetState.active ? 'Шпаргалка вставлена из буфера' : 'Буфер пуст', 2000);
      } catch (e) {
        showStatus('Не удалось прочитать буфер обмена: ' + (e && e.message ? e.message : e));
      }
    });
  }

  const csClearBtn = $('#cs-clear-btn');
  if (csClearBtn) {
    csClearBtn.addEventListener('click', async () => {
      await applyLiveCheatsheet('');
      showToast('Шпаргалка очищена (общий режим)', 2000);
    });
  }

  const csSaveBtn = $('#cs-save-btn');
  if (csSaveBtn) {
    csSaveBtn.addEventListener('click', async () => {
      await applyLiveCheatsheet();
      showToast(cheatsheetState.active ? 'Шпаргалка применена' : 'Общий режим включён', 2000);
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !scrim.classList.contains('hidden')) {
      e.preventDefault();
      void closeSettings();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === ',') {
      e.preventDefault();
      if (scrim.classList.contains('hidden')) void openSettings('keys');
      else void closeSettings();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key >= '1' && e.key <= '8') {
      const idx = Number(e.key) - 1;
      if (cardOrder[idx]) {
        e.preventDefault();
        selectCard(cardOrder[idx]);
      }
    }
  });

  // ---- click-through, dragging & edge resizing ----------------------------
  let ignoring = null;
  let dragging = false;
  let resizing = false;
  let activeResizeEdge = null;
  function setIgnore(v) { if (v !== ignoring) { ignoring = v; cue.setIgnoreMouse(v); } }
  document.addEventListener('mousemove', (e) => {
    if (dragging || resizing) { setIgnore(false); return; }
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const overUI = !!(el && el.closest && el.closest('#toolbar, #panel-wrap, #transcript-sidebar, #settings-scrim'));
    setIgnore(!overUI);
  });
  setIgnore(true);

  const dragHandle = document.querySelector('.drag-pill');
  if (dragHandle) {
    dragHandle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      dragging = true;
      setIgnore(false);
      dragHandle.setPointerCapture(event.pointerId);
      cue.dragWindow({ action: 'start', x: event.screenX, y: event.screenY });
      event.preventDefault();
    });
    dragHandle.addEventListener('pointermove', (event) => {
      if (dragging) cue.dragWindow({ action: 'move', x: event.screenX, y: event.screenY });
    });
    const endWindowDrag = () => {
      if (!dragging) return;
      dragging = false;
      cue.dragWindow({ action: 'end' });
    };
    dragHandle.addEventListener('pointerup', endWindowDrag);
    dragHandle.addEventListener('pointercancel', endWindowDrag);
    dragHandle.addEventListener('lostpointercapture', endWindowDrag);
    window.addEventListener('blur', endWindowDrag);
  }

  document.querySelectorAll('.win-resize-edge').forEach((edgeEl) => {
    const edge = edgeEl.dataset.edge || 'se';
    edgeEl.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      resizing = true;
      activeResizeEdge = edge;
      setIgnore(false);
      document.body.classList.add('is-resizing');
      document.body.dataset.resizeEdge = edge;
      if (panelWrap) panelWrap.classList.add('resizing');
      if (!autoSplitActive) {
        normalCustomSized = true;
        syncCompactBarState();
      }
      edgeEl.setPointerCapture(event.pointerId);
      cue.resizeWindow({ action: 'start', edge, x: event.screenX, y: event.screenY });
      event.preventDefault();
      event.stopPropagation();
    });

    edgeEl.addEventListener('pointermove', (event) => {
      if (!resizing || activeResizeEdge !== edge) return;
      cue.resizeWindow({ action: 'move', edge, x: event.screenX, y: event.screenY });
    });

    const endResize = () => {
      if (!resizing || activeResizeEdge !== edge) return;
      resizing = false;
      activeResizeEdge = null;
      document.body.classList.remove('is-resizing');
      delete document.body.dataset.resizeEdge;
      if (panelWrap) panelWrap.classList.remove('resizing');
      cue.resizeWindow({ action: 'end' });
    };
    edgeEl.addEventListener('pointerup', endResize);
    edgeEl.addEventListener('pointercancel', endResize);
    edgeEl.addEventListener('lostpointercapture', endResize);
    window.addEventListener('blur', endResize);

    edgeEl.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      resizing = false;
      activeResizeEdge = null;
      document.body.classList.remove('is-resizing');
      delete document.body.dataset.resizeEdge;
      if (panelWrap) panelWrap.classList.remove('resizing');
      if (!autoSplitActive) {
        normalCustomSized = false;
        syncCompactBarState();
      }
      cue.resizeWindow({ action: 'reset' });
      showToast('Размер окна сброшен', 1600);
    });
  });

  // ---- boot: auto-load GigaAM + auto-start recording ----------------------
  (async function boot() {
    settings = await cue.settingsGet();
    cheatsheetState = await cue.cheatsheetGet();
    normalCustomSized = !!(settings && (settings.windowWidth || settings.windowHeight));

    applyPlatformLabels();
    updateContextBadge();
    updateModelBadge();
    updateAutoModeUI((settings.localGigaam && settings.localGigaam.autoMode) || 'off');
    showHotkeyHelp();
    syncPlaceholder();
    updateSendButtonState();

    const st = await cue.captureState();
    setLiveDotState(st.active ? 'idle' : 'loading');
    $('#stop-btn').classList.toggle('active', st.active);

    if (!st.active) {
      updateSttLabel(`Запускаю запись и ${engineLabel}…`, 'loading');
      cue.notifyAutoCaptureReady();
    } else {
      sttState = 'local';
      updateSttLabel(`${engineLabel} готов · ${HOTKEYS.audio} для ответа`, 'local');
      refreshReadyStatusLabel();
    }
  })();
})();
