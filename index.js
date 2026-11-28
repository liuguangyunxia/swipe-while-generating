/**
 * Roll时可看旧消息 (Swipe Reader / swipe-while-generating)
 *
 * 原理说明：
 * 酒馆在最后一楼向右滑重 Roll（Generate('swipe')）时：
 * 1. 会把 chat[mesId].swipe_id 指向新槽位（等于旧 swipes.length），但旧消息依然完好保存在 chat[mesId].swipes[0 .. N-1] 与 swipe_info[0 .. N-1] 中；
 * 2. 原生 hideSwipeButtons() 会给 body 加上 .hideAllSwipeButtons，且 swipe() 在 isGenerating() 时直接拦截报错；
 * 3. StreamingProcessor 会持续往原生 .mes_text / .mes_reasoning_details 写入流式内容。
 *
 * 本扩展采用只读预览层（Non-destructive Preview Layer）方案：
 * - 不修改正在生成的 chat[mesId].swipe_id 或 .mes，确保后台流式输出、假流式等待、正则、MVU 变量与保存逻辑按原生流程运行；
 * - 生成期间保留最后一楼的左右翻页箭头、键盘方向键与触屏左右滑手势；
 * - 当用户在生成期间向左翻看旧消息时，临时隐藏原生实时 .mes_text，在同位置挂载只读预览层展示旧版文本与思考过程；
 * - 若用户在看旧消息时后台新消息生成完毕，不强制打断阅读，仅更新状态条提示，可随时向右滑回最新结果。
 */

const EXT_ID = 'swipe-while-generating';
const SETTINGS_KEY = 'swipe_while_generating';

const defaultSettings = {
  enabled: true,
  keepReadingOnFinish: true, // 生成完成时若正在阅读旧swipe，保持在旧swipe不强行跳走
  blockAutoScrollWhileReading: true, // 阅读旧swipe时阻止流式输出把聊天框强行拉到底部
};

const state = {
  active: false,          // 当前是否处于 swipe 生成会话（或生成刚结束但仍停留在旧消息预览态）
  generating: false,      // 后台是否仍在生成中
  startedAt: 0,           // 本次 swipe 生成启动时间戳（防止 pingServer 期间过早误判结束）
  mesId: -1,              // 目标最后一楼 mesId
  liveSwipeId: -1,        // 正在生成的新槽位索引（通常等于启动时的 swipes.length）
  oldSwipeCount: 0,       // 旧版本数量
  viewingSwipeId: -1,     // 当前正在看的索引；等于 liveSwipeId 表示正在看实时生成画面
  scrollGuardInstalled: false,
  jqSwipeGuardInstalled: false,
};

function getCtx() {
  return globalThis.SillyTavern?.getContext?.();
}

function getSettings() {
  const ctx = getCtx();
  if (!ctx?.extensionSettings) return defaultSettings;
  if (!ctx.extensionSettings[SETTINGS_KEY]) {
    ctx.extensionSettings[SETTINGS_KEY] = { ...defaultSettings };
  }
  return Object.assign({}, defaultSettings, ctx.extensionSettings[SETTINGS_KEY]);
}

function getLastMesElement(mesId = state.mesId) {
  if (mesId < 0) return document.querySelector('#chat > .mes.last_mes');
  return document.querySelector(`#chat > .mes[mesid="${mesId}"]`) || document.querySelector('#chat > .mes.last_mes');
}

function isViewingHistory() {
  return state.active && state.viewingSwipeId >= 0 && state.viewingSwipeId < state.liveSwipeId;
}

/**
 * 格式化消息正文 HTML（复用酒馆原生 messageFormatting，保留 Markdown / 引号高亮 / 正则显示效果）
 */
function formatSwipeHtml(message, rawText, mesId) {
  const ctx = getCtx();
  const text = String(rawText ?? '');
  if (typeof ctx?.messageFormatting === 'function') {
    try {
      return ctx.messageFormatting(
        text,
        message?.name ?? '',
        Boolean(message?.is_system),
        Boolean(message?.is_user),
        mesId,
        {},
        false,
      );
    } catch (err) {
      console.warn(`[${EXT_ID}] messageFormatting failed, fallback to basic escape:`, err);
    }
  }
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML.replace(/\n/g, '<br>');
}

function formatReasoningHtml(rawReasoning, mesId) {
  const ctx = getCtx();
  const text = String(rawReasoning ?? '').trim();
  if (!text) return '';
  if (typeof ctx?.messageFormatting === 'function') {
    try {
      return ctx.messageFormatting(text, '', false, false, mesId, {}, true);
    } catch {
      // fallback
    }
  }
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML.replace(/\n/g, '<br>');
}

/**
 * 更新底部计数器与左右箭头状态
 */
function syncControlsUI() {
  const mesEl = getLastMesElement();
  if (!state.active || !mesEl) {
    document.body.classList.remove('swg-active');
    return;
  }

  document.body.classList.add('swg-active');

  const totalSlots = state.liveSwipeId + 1; // 旧 swipes (0..liveSwipeId-1) + 新生成槽位 (liveSwipeId)
  const currentNum = state.viewingSwipeId + 1;

  mesEl.classList.toggle('swg-at-start', state.viewingSwipeId <= 0);
  mesEl.classList.toggle('swg-at-live', state.viewingSwipeId >= state.liveSwipeId);
  mesEl.classList.toggle('swg-viewing-history', isViewingHistory());

  const counterEl = mesEl.querySelector('.swipes-counter');
  if (counterEl) {
    counterEl.hidden = false;
    counterEl.removeAttribute('hidden');
    counterEl.textContent = `${currentNum}\u200b/\u200b${totalSlots}`;
  }
}

/**
 * 渲染或移除旧 Swipe 预览层
 */
function renderPreviewLayer() {
  const ctx = getCtx();
  const mesEl = getLastMesElement();
  if (!mesEl || !ctx?.chat) return;

  const message = ctx.chat[state.mesId];
  if (!message) return;

  let wrap = mesEl.querySelector('.swg-preview-wrap');

  // 如果已经回到实时生成槽位，移除预览层，恢复显示原生实时 DOM
  if (!isViewingHistory()) {
    if (wrap) wrap.remove();
    mesEl.classList.remove('swg-viewing-history');
    syncControlsUI();
    return;
  }

  const swipeIdx = state.viewingSwipeId;
  const rawSwipeText = message.swipes?.[swipeIdx] ?? '';
  const swipeInfo = message.swipe_info?.[swipeIdx] ?? {};
  const reasoningText = swipeInfo?.extra?.reasoning ?? '';

  const mesBlock = mesEl.querySelector('.mes_block');
  const nativeMesText = mesBlock?.querySelector('.mes_text:not(.swg-preview-text)');
  if (!mesBlock || !nativeMesText) return;

  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'swg-preview-wrap';
    nativeMesText.insertAdjacentElement('beforebegin', wrap);
  }

  const liveLen = String(message.mes ?? '').replace(/^\.\.\.$/, '').length;
  const progressHint = liveLen > 0 ? ` (${liveLen} 字)` : '';
  const statusText = state.generating
    ? `正在浏览旧回复 (${swipeIdx + 1}/${state.oldSwipeCount}) · 后台正在重Roll第 ${state.liveSwipeId + 1} 条${progressHint}...`
    : `旧回复预览 (${swipeIdx + 1}/${state.oldSwipeCount}) · 新回复第 ${state.liveSwipeId + 1} 条已生成完毕`;

  const reasoningHtml = formatReasoningHtml(reasoningText, state.mesId);
  const messageHtml = formatSwipeHtml(message, rawSwipeText, state.mesId);

  wrap.innerHTML = `
    <div class="swg-banner ${state.generating ? '' : 'is-done'}">
      <div class="swg-banner-left">
        <span class="swg-dot"></span>
        <span class="swg-status-text"></span>
      </div>
      <div class="swg-return-btn" role="button" tabindex="0">切回新消息 →</div>
    </div>
    ${reasoningHtml ? `
      <details class="mes_reasoning_details swg-preview-reasoning" data-has-content="true">
        <summary class="mes_reasoning_summary flex-container">
          <div class="mes_reasoning_header_block flex-container">
            <div class="mes_reasoning_header flex-container">
              <span class="mes_reasoning_header_title">历史思考过程 (#${swipeIdx + 1})</span>
              <div class="mes_reasoning_arrow fa-solid fa-chevron-up"></div>
            </div>
          </div>
        </summary>
        <div class="mes_reasoning">${reasoningHtml}</div>
      </details>
    ` : ''}
    <div class="mes_text swg-preview-text">${messageHtml}</div>
  `;

  const statusSpan = wrap.querySelector('.swg-status-text');
  if (statusSpan) statusSpan.textContent = statusText;

  const returnBtn = wrap.querySelector('.swg-return-btn');
  returnBtn?.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    void jumpToLiveSwipe();
  });

  syncControlsUI();
}

/**
 * 切回最新（正在生成或刚生成完的）槽位
 */
async function jumpToLiveSwipe() {
  if (!state.active) return;
  state.viewingSwipeId = state.liveSwipeId;
  renderPreviewLayer();

  // 如果后台已经生成完毕，退出本扩展接管态，交还给酒馆原生状态
  if (!state.generating) {
    cleanupSession();
    const ctx = getCtx();
    ctx?.swipe?.refresh?.(true, false);
  }
}

/**
 * 在生成期间向左/向右切换预览槽位
 * @param {'left' | 'right'} dir
 */
async function stepPreviewSwipe(dir) {
  if (!state.active) return false;

  if (dir === 'left') {
    if (state.viewingSwipeId <= 0) {
      return true; // 已在第一条，消费事件但不越界循环
    }
    state.viewingSwipeId -= 1;
    renderPreviewLayer();
    return true;
  }

  if (dir === 'right') {
    if (state.viewingSwipeId >= state.liveSwipeId) {
      // 已在实时生成槽位，消费事件，禁止在生成中重复触发第二次 overswipe
      return true;
    }
    state.viewingSwipeId += 1;
    if (state.viewingSwipeId >= state.liveSwipeId) {
      await jumpToLiveSwipe();
    } else {
      renderPreviewLayer();
    }
    return true;
  }

  return false;
}

function cleanupSession() {
  const mesEl = getLastMesElement();
  if (mesEl) {
    mesEl.querySelector('.swg-preview-wrap')?.remove();
    mesEl.classList.remove('swg-viewing-history', 'swg-at-start', 'swg-at-live');
  }
  document.body.classList.remove('swg-active');
  state.active = false;
  state.generating = false;
  state.mesId = -1;
  state.liveSwipeId = -1;
  state.oldSwipeCount = 0;
  state.viewingSwipeId = -1;
}

/**
 * 当生成启动时检查是否为最后一楼的 Swipe 重生成
 */
function onGenerationStarted(type, _options, dryRun) {
  if (dryRun) return;
  if (!getSettings().enabled) return;

  // 如果上一次会话残留，先清理
  if (state.active) {
    cleanupSession();
  }

  if (type !== 'swipe') return;

  const ctx = getCtx();
  if (!ctx?.chat || ctx.chat.length === 0) return;

  const mesId = ctx.chat.length - 1;
  const message = ctx.chat[mesId];
  if (!message || message.is_user) return;

  const swipes = Array.isArray(message.swipes) ? message.swipes : [];
  const liveId = typeof message.swipe_id === 'number' ? message.swipe_id : swipes.length;
  const oldCount = Math.min(swipes.length, liveId);
  if (oldCount < 1) return;

  state.active = true;
  state.generating = true;
  state.startedAt = Date.now();
  state.mesId = mesId;
  state.liveSwipeId = liveId;
  state.oldSwipeCount = oldCount;
  state.viewingSwipeId = liveId;

  // 延迟一帧等待原生 hideSwipeButtons() 执行完毕后再挂载样式与计数器
  requestAnimationFrame(() => {
    if (!state.active) return;
    syncControlsUI();
  });
}

/**
 * 流式输出时保持计数器与后台字数提示更新
 */
function onStreamTick() {
  if (!state.active) return;
  syncControlsUI();
  if (isViewingHistory()) {
    const mesEl = getLastMesElement();
    const statusSpan = mesEl?.querySelector('.swg-status-text');
    const ctx = getCtx();
    const rawMes = String(ctx?.chat?.[state.mesId]?.mes ?? '');
    const liveLen = rawMes === '...' ? 0 : rawMes.length;
    if (statusSpan && state.generating) {
      const progressHint = liveLen > 0 ? ` (${liveLen} 字)` : '';
      statusSpan.textContent = `正在浏览旧回复 (${state.viewingSwipeId + 1}/${state.oldSwipeCount}) · 后台正在重Roll第 ${state.liveSwipeId + 1} 条${progressHint}...`;
    }
  }
}

/**
 * 生成结束（正常完成 / 停止 / 报错）
 */
function onGenerationEnded(reason = 'done') {
  if (!state.active) return;
  state.generating = false;

  const ctx = getCtx();
  const message = ctx?.chat?.[state.mesId];

  // 如果用户提前点了停止或生成未落入有效新槽位（例如流式刚创建 '...' 空占位就被打断）
  const lastSlotIdx = Array.isArray(message?.swipes) ? message.swipes.length - 1 : -1;
  const lastSlotText = lastSlotIdx >= 0 ? message.swipes[lastSlotIdx] : undefined;
  const hasValidNewSlot = (
    message &&
    Array.isArray(message.swipes) &&
    message.swipes.length > state.oldSwipeCount &&
    typeof lastSlotText === 'string' &&
    lastSlotText !== '...'
  );

  if (!hasValidNewSlot) {
    // 清理可能因意外中断残留的 undefined / '...' 幽灵尾槽，并恢复指针到最后一页有效记录，防止后续翻页卡死成空白
    if (message && Array.isArray(message.swipes) && message.swipes.length > state.oldSwipeCount) {
      if (lastSlotText === undefined || (reason === 'stopped' && lastSlotText === '...')) {
        message.swipes.length = state.oldSwipeCount;
        if (Array.isArray(message.swipe_info) && message.swipe_info.length > state.oldSwipeCount) {
          message.swipe_info.length = state.oldSwipeCount;
        }
        message.swipe_id = Math.max(0, state.oldSwipeCount - 1);
        message.mes = message.swipes[message.swipe_id] ?? message.mes;
      }
    }
    cleanupSession();
    ctx?.swipe?.refresh?.(true, false);
    return;
  }

  // 确保 liveSwipeId 对齐最终的新槽位
  state.liveSwipeId = message.swipes.length - 1;

  if (isViewingHistory() && getSettings().keepReadingOnFinish && reason === 'done') {
    // 用户正在浏览旧消息时不强制切走，仅更新顶部状态条提示
    renderPreviewLayer();
    if (globalThis.toastr) {
      globalThis.toastr.success('新回复已生成完毕，向右滑动或点击顶部栏可查看', 'Swipe 完成', { timeOut: 2500 });
    }
  } else {
    cleanupSession();
  }
}

/**
 * 拦截点击、触屏左右滑手势、键盘左右方向键（使用捕获阶段优先于酒馆原生监听器）
 */
function installInputInterceptors() {
  let lastTouchHandledAt = 0;

  // 1. 捕获阶段拦截 .last_mes .swipe_left / .swipe_right 点击
  document.addEventListener('click', (e) => {
    if (!state.active) return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    const leftBtn = target.closest('#chat .mes.last_mes .swipe_left');
    if (leftBtn) {
      e.preventDefault();
      e.stopImmediatePropagation();
      void stepPreviewSwipe('left');
      return;
    }

    const rightBtn = target.closest('#chat .mes.last_mes .swipe_right');
    if (rightBtn) {
      e.preventDefault();
      e.stopImmediatePropagation();
      void stepPreviewSwipe('right');
      return;
    }
  }, true);

  // 2A. 捕获阶段拦截 swiped-events.js 派发的 swiped-right / swiped-left
  document.addEventListener('swiped-right', (e) => {
    if (!state.active) return;
    const ctx = getCtx();
    if (ctx?.powerUserSettings?.gestures === false) return;
    if (ctx?.Popup?.util?.isPopupOpen?.()) return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target || !target.closest('#chat .mes.last_mes')) return;
    if (document.getElementById('curEditTextarea')) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    if (Date.now() - lastTouchHandledAt < 250) return;
    lastTouchHandledAt = Date.now();
    void stepPreviewSwipe('left');
  }, true);

  document.addEventListener('swiped-left', (e) => {
    if (!state.active) return;
    const ctx = getCtx();
    if (ctx?.powerUserSettings?.gestures === false) return;
    if (ctx?.Popup?.util?.isPopupOpen?.()) return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target || !target.closest('#chat .mes.last_mes')) return;
    if (document.getElementById('curEditTextarea')) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    if (Date.now() - lastTouchHandledAt < 250) return;
    lastTouchHandledAt = Date.now();
    void stepPreviewSwipe('right');
  }, true);

  // 2B. 独立高精度触屏手势兜底：原生 swiped-events.js 要求 startEl === e.target 极其苛刻（在流式刷新的 DOM 或跨段落滑动时经常失灵）
  let touchStartX = null;
  let touchStartY = null;
  let touchStartTime = 0;
  let touchInLastMes = false;

  document.addEventListener('touchstart', (e) => {
    if (!state.active || e.touches.length !== 1) {
      touchInLastMes = false;
      return;
    }
    const ctx = getCtx();
    if (ctx?.powerUserSettings?.gestures === false || ctx?.Popup?.util?.isPopupOpen?.()) {
      touchInLastMes = false;
      return;
    }
    const target = e.target instanceof Element ? e.target : null;
    if (!target || !target.closest('#chat .mes.last_mes') || target.closest('pre, code, .swg-return-btn') || document.getElementById('curEditTextarea')) {
      touchInLastMes = false;
      return;
    }
    touchInLastMes = true;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
    touchStartTime = Date.now();
  }, { passive: true });

  document.addEventListener('touchend', (e) => {
    if (!state.active || !touchInLastMes || touchStartX === null || touchStartY === null) return;
    touchInLastMes = false;
    if (Date.now() - lastTouchHandledAt < 250) return;

    const changed = e.changedTouches?.[0];
    if (!changed) return;

    const dx = changed.clientX - touchStartX;
    const dy = changed.clientY - touchStartY;
    const dt = Date.now() - touchStartTime;

    // 水平位移 > 45px，且明显大于垂直滚动位移，且在 600ms 内完成
    if (dt <= 600 && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      lastTouchHandledAt = Date.now();
      // 手指向右滑 (dx > 0) => 看左边更早的旧消息 ('left')；手指向左滑 (dx < 0) => 看右边更新的消息 ('right')
      void stepPreviewSwipe(dx > 0 ? 'left' : 'right');
    }
  }, { passive: true });

  // 3. 捕获阶段拦截桌面/外接键盘左右方向键
  document.addEventListener('keydown', (e) => {
    if (!state.active) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;

    const ctx = getCtx();
    if (ctx?.Popup?.util?.isPopupOpen?.()) return;

    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)) {
      if (activeEl.id !== 'send_textarea' || activeEl.value !== '') return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();
    void stepPreviewSwipe(e.key === 'ArrowLeft' ? 'left' : 'right');
  }, true);

  // 4. 拦截 jQuery .trigger('click') 合成事件！
  // 原生 RossAscends-mods.js 或其他脚本调用 $('.swipe_left:last').trigger('click') 时，
  // jQuery 不会触发原生 DOM addEventListener('click', ..., true)，会直接穿透进酒馆原生 swipe() 导致在流式生成中途打断流并制造 undefined 空白槽位！
  const installJQueryGuards = () => {
    const jq = globalThis.jQuery;
    if (!jq?.fn) return;

    if (!state.jqSwipeGuardInstalled) {
      state.jqSwipeGuardInstalled = true;
      jq(document).on('click.swgGuard', '.last_mes .swipe_left, .last_mes .swipe_right', function (e) {
        if (!state.active) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const isLeft = jq(this).hasClass('swipe_left');
        if (Date.now() - lastTouchHandledAt < 200) return false;
        lastTouchHandledAt = Date.now();
        void stepPreviewSwipe(isLeft ? 'left' : 'right');
        return false;
      });

      // 把本拦截器移到 jQuery document click 队列最前面，确保先于原生 $(document).on('click', '.last_mes .swipe_left') 执行
      const events = jq._data?.(document, 'events')?.click;
      if (Array.isArray(events) && events.length > 1) {
        const idx = events.findIndex((h) => h.namespace === 'swgGuard');
        if (idx > 0) {
          const [guardHandler] = events.splice(idx, 1);
          events.unshift(guardHandler);
        }
      }
    }

    // 5. 阅读旧消息时，防止流式输出 scrollChatToBottom 把正在阅读长文的视线强行拽到底部
    if (!state.scrollGuardInstalled && jq.fn.scrollTop) {
      state.scrollGuardInstalled = true;
      if (!jq.fn.scrollTop.__swgPatched) {
        const origScrollTop = jq.fn.scrollTop;
        const patched = function (...args) {
          if (
            args.length > 0 &&
            this?.[0]?.id === 'chat' &&
            isViewingHistory() &&
            state.generating &&
            getSettings().blockAutoScrollWhileReading
          ) {
            return this;
          }
          return origScrollTop.apply(this, args);
        };
        patched.__swgPatched = true;
        jq.fn.scrollTop = patched;
      }
    }
  };

  installJQueryGuards();
  setTimeout(installJQueryGuards, 1500);
}

function init() {
  const ctx = getCtx();
  if (!ctx?.eventSource || !ctx?.eventTypes) {
    setTimeout(init, 300);
    return;
  }

  const { eventSource, eventTypes } = ctx;

  installInputInterceptors();

  eventSource.on(eventTypes.GENERATION_STARTED, onGenerationStarted);
  if (eventTypes.STREAM_TOKEN_RECEIVED) {
    eventSource.on(eventTypes.STREAM_TOKEN_RECEIVED, onStreamTick);
  }
  eventSource.on(eventTypes.GENERATION_ENDED, () => onGenerationEnded('done'));
  eventSource.on(eventTypes.GENERATION_STOPPED, () => onGenerationEnded('stopped'));
  eventSource.on(eventTypes.CHAT_CHANGED, () => cleanupSession());

  // 兜底轮询：防止极少数上游报错未派发 GENERATION_ENDED 导致状态残留
  // 注意：GENERATION_STARTED 到 deactivateSendButtons() 之间隔着异步 pingServer()，故至少等待启动满 2500ms 后再做空闲兜底检查
  setInterval(() => {
    if (!state.active || !state.generating) return;
    if (Date.now() - state.startedAt < 2500) return;
    const stopBtn = document.getElementById('mes_stop');
    const isBodyGenerating = document.body.dataset.generating === 'true';
    const isBodySwiping = document.body.dataset.swiping === 'true';
    const stopVisible = stopBtn && getComputedStyle(stopBtn).display !== 'none';
    if (!isBodyGenerating && !isBodySwiping && !stopVisible) {
      onGenerationEnded('stopped');
    }
  }, 1000);

  console.info(`[${EXT_ID}] 已加载：重Roll生成期间可自由向左翻阅旧消息`);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}