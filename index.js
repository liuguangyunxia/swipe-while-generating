/**
 * Roll时可看旧消息 (Swipe Reader / swipe-while-generating)
 *
 * 原理与防冲突要点：
 * 1. 只在「正在生成中（state.generating === true）」接管最后一楼的左右翻页，使用只读预览层（.swg-preview-body）展示旧回复；
 * 2. 预览层严禁使用 `.mes_text` 类名！否则酒馆原生 `messageElement.find('.mes_text').html(...)` 与酒馆助手 `StreamingOne.vue` 的 `.addClass('hidden!')` 会同时污染两个节点，导致生成结束后所有页变空白；
 * 3. 一旦后台新回复生成完毕：
 *    - 若用户正在看旧回复且开启了「防打断阅读」，立即移除所有自定义覆盖层与拦截器，直接调用酒馆原生无动画 `swipe.to` 切到用户正在读的那一页旧回复，把 100% 原生翻页权交还给酒馆！
 *    - 这样生成结束后无论是往左滑、往右滑看新消息、还是再点重 Roll，走的全都是原生逻辑，彻底杜绝状态残留或空白页。
 */

import { addCopyToCodeBlocks } from '../../../../script.js';

const EXT_ID = 'swipe-while-generating';
const SETTINGS_KEY = 'swipe_while_generating';

const defaultSettings = {
  enabled: true,
  keepReadingOnFinish: true,        // 生成完成时若正在阅读旧swipe，停留在当前旧swipe不强行跳走
  blockAutoScrollWhileReading: true, // 阅读旧swipe时阻止流式输出把聊天框强行拉到底部
};

const state = {
  active: false,
  generating: false,
  startedAt: 0,
  mesId: -1,
  liveSwipeId: -1,
  oldSwipeCount: 0,
  viewingSwipeId: -1,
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

function syncControlsUI() {
  const mesEl = getLastMesElement();
  if (!state.active || !mesEl) {
    document.body.classList.remove('swg-active');
    return;
  }

  document.body.classList.add('swg-active');

  const totalSlots = state.liveSwipeId + 1;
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

function renderPreviewLayer() {
  const ctx = getCtx();
  const mesEl = getLastMesElement();
  if (!mesEl || !ctx?.chat) return;

  const message = ctx.chat[state.mesId];
  if (!message) return;

  let wrap = mesEl.querySelector('.swg-preview-wrap');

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
  const nativeMesText = mesBlock?.querySelector('.mes_text');
  if (!mesBlock || !nativeMesText) return;

  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'swg-preview-wrap';
    nativeMesText.insertAdjacentElement('beforebegin', wrap);
  }

  const liveLen = String(message.mes ?? '').replace(/^\.\.\.$/, '').length;
  const progressHint = liveLen > 0 ? ` (${liveLen} 字)` : '';
  const statusText = `正在浏览旧回复 (${swipeIdx + 1}/${state.oldSwipeCount}) · 后台正在重Roll第 ${state.liveSwipeId + 1} 条${progressHint}...`;

  const reasoningHtml = formatReasoningHtml(reasoningText, state.mesId);
  const messageHtml = formatSwipeHtml(message, rawSwipeText, state.mesId);

  // 注意：正文容器使用 .swg-preview-body，绝不挂 .mes_text 类名！
  wrap.innerHTML = `
    <div class="swg-banner">
      <div class="swg-banner-left">
        <span class="swg-dot"></span>
        <span class="swg-status-text"></span>
      </div>
      <div class="swg-return-btn" role="button" tabindex="0">切回生成画面 →</div>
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
    <div class="swg-preview-body">${messageHtml}</div>
  `;

  // 原生格式化只生成 HTML；高亮和复制按钮需要在预览挂载后单独初始化。
  // 仅处理新建的预览子树，避免重复处理仍在后台更新的原生正文。
  try {
    addCopyToCodeBlocks(wrap);
  } catch (err) {
    console.warn(`[${EXT_ID}] preview code block initialization failed:`, err);
  }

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

async function jumpToLiveSwipe() {
  if (!state.active) return;
  state.viewingSwipeId = state.liveSwipeId;
  renderPreviewLayer();
}

async function stepPreviewSwipe(dir) {
  if (!state.active || !state.generating) return false;

  if (dir === 'left') {
    if (state.viewingSwipeId <= 0) {
      return true;
    }
    state.viewingSwipeId -= 1;
    renderPreviewLayer();
    return true;
  }

  if (dir === 'right') {
    if (state.viewingSwipeId >= state.liveSwipeId) {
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
    // 兜底确保原生 .mes_text 未残留任何第三方隐藏类（但若 TH-streaming 存在则尊重酒馆助手状态）
    const nativeMesText = mesEl.querySelector('.mes_block .mes_text');
    const hasThStreaming = mesEl.querySelector('.mes_block .TH-streaming');
    if (nativeMesText && !hasThStreaming) {
      nativeMesText.classList.remove('hidden!');
      nativeMesText.style.display = '';
    }
  }
  document.body.classList.remove('swg-active');
  state.active = false;
  state.generating = false;
  state.startedAt = 0;
  state.mesId = -1;
  state.liveSwipeId = -1;
  state.oldSwipeCount = 0;
  state.viewingSwipeId = -1;
}

function onGenerationStarted(type, _options, dryRun) {
  if (dryRun) return;
  if (!getSettings().enabled) return;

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

  requestAnimationFrame(() => {
    if (!state.active) return;
    syncControlsUI();
  });
}

function onStreamTick() {
  if (!state.active || !state.generating) return;
  syncControlsUI();
  if (isViewingHistory()) {
    const mesEl = getLastMesElement();
    const statusSpan = mesEl?.querySelector('.swg-status-text');
    const ctx = getCtx();
    const rawMes = String(ctx?.chat?.[state.mesId]?.mes ?? '');
    const liveLen = rawMes === '...' ? 0 : rawMes.length;
    if (statusSpan) {
      const progressHint = liveLen > 0 ? ` (${liveLen} 字)` : '';
      statusSpan.textContent = `正在浏览旧回复 (${state.viewingSwipeId + 1}/${state.oldSwipeCount}) · 后台正在重Roll第 ${state.liveSwipeId + 1} 条${progressHint}...`;
    }
  }
}

/**
 * 生成结束时：彻底卸载预览层，将页面状态 100% 交还给酒馆原生 Swipe 管理！
 */
async function onGenerationEnded(reason = 'done') {
  if (!state.active) return;

  const wasViewingHistory = isViewingHistory();
  const targetHistoryIdx = state.viewingSwipeId;
  const targetMesId = state.mesId;
  const oldCount = state.oldSwipeCount;

  // 第一时间卸除所有自定义预览 DOM 与 CSS 接管，确保酒馆原生渲染与 TavernHelper 不受任何干扰
  cleanupSession();

  const ctx = getCtx();
  const message = ctx?.chat?.[targetMesId];
  if (!ctx || !message || !Array.isArray(message.swipes)) return;

  const lastSlotIdx = message.swipes.length - 1;
  const lastSlotText = lastSlotIdx >= 0 ? message.swipes[lastSlotIdx] : undefined;
  const hasValidNewSlot = (
    message.swipes.length > oldCount &&
    typeof lastSlotText === 'string' &&
    lastSlotText !== '...'
  );

  // 若被提前中止或出错导致尾槽为空占位，裁剪掉坏尾槽并刷新原生计数器
  if (!hasValidNewSlot) {
    if (message.swipes.length > oldCount && (lastSlotText === undefined || (reason === 'stopped' && lastSlotText === '...'))) {
      message.swipes.length = oldCount;
      if (Array.isArray(message.swipe_info) && message.swipe_info.length > oldCount) {
        message.swipe_info.length = oldCount;
      }
      message.swipe_id = Math.max(0, oldCount - 1);
      message.mes = message.swipes[message.swipe_id] ?? message.mes;
    }
    ctx.swipe?.refresh?.(true, false);
    return;
  }

  // 如果生成完成时用户正在阅读旧消息，调用酒馆原生无动画 swipe.to 平滑切回那条旧消息（新消息已安全保存在最后一页，随时可原生右滑查看！）
  if (wasViewingHistory && getSettings().keepReadingOnFinish && reason === 'done') {
    setTimeout(async () => {
      try {
        if (typeof ctx.swipe?.to === 'function' && document.body.dataset.generating !== 'true') {
          await ctx.swipe.to(null, 'left', {
            source: 'swipe_picker',
            forceMesId: targetMesId,
            forceSwipeId: targetHistoryIdx,
            forceDuration: 0,
          });
        }
        ctx.swipe?.refresh?.(true, false);
        if (globalThis.toastr) {
          globalThis.toastr.success(
            `新回复已存入第 ${message.swipes.length}/${message.swipes.length} 页，向右滑动即可查看`,
            'Swipe 完成',
            { timeOut: 2600 },
          );
        }
      } catch (err) {
        console.warn(`[${EXT_ID}] 切回旧页失败:`, err);
      }
    }, 30);
  } else {
    ctx.swipe?.refresh?.(true, false);
  }
}

function installInputInterceptors() {
  let lastTouchHandledAt = 0;

  // 仅在 state.active && state.generating（真正后台生成期间）拦截翻页；生成一旦结束完全放行给酒馆原生！
  const shouldIntercept = () => state.active && state.generating;

  // 1. 捕获阶段拦截 .last_mes .swipe_left / .swipe_right 点击
  document.addEventListener('click', (e) => {
    if (!shouldIntercept()) return;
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
    if (!shouldIntercept()) return;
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
    if (!shouldIntercept()) return;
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

  // 2B. 独立触屏手势兜底
  let touchStartX = null;
  let touchStartY = null;
  let touchStartTime = 0;
  let touchInLastMes = false;

  document.addEventListener('touchstart', (e) => {
    if (!shouldIntercept() || e.touches.length !== 1) {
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
    if (!shouldIntercept() || !touchInLastMes || touchStartX === null || touchStartY === null) return;
    touchInLastMes = false;
    if (Date.now() - lastTouchHandledAt < 250) return;

    const changed = e.changedTouches?.[0];
    if (!changed) return;

    const dx = changed.clientX - touchStartX;
    const dy = changed.clientY - touchStartY;
    const dt = Date.now() - touchStartTime;

    if (dt <= 600 && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      lastTouchHandledAt = Date.now();
      void stepPreviewSwipe(dx > 0 ? 'left' : 'right');
    }
  }, { passive: true });

  // 3. 捕获阶段拦截桌面/外接键盘左右方向键
  document.addEventListener('keydown', (e) => {
    if (!shouldIntercept()) return;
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

  // 4. 拦截 jQuery .trigger('click') 合成事件（仅生成中）
  const installJQueryGuards = () => {
    const jq = globalThis.jQuery;
    if (!jq?.fn) return;

    if (!state.jqSwipeGuardInstalled) {
      state.jqSwipeGuardInstalled = true;
      jq(document).on('click.swgGuard', '.last_mes .swipe_left, .last_mes .swipe_right', function (e) {
        if (!shouldIntercept()) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const isLeft = jq(this).hasClass('swipe_left');
        if (Date.now() - lastTouchHandledAt < 200) return false;
        lastTouchHandledAt = Date.now();
        void stepPreviewSwipe(isLeft ? 'left' : 'right');
        return false;
      });

      const events = jq._data?.(document, 'events')?.click;
      if (Array.isArray(events) && events.length > 1) {
        const idx = events.findIndex((h) => h.namespace === 'swgGuard');
        if (idx > 0) {
          const [guardHandler] = events.splice(idx, 1);
          events.unshift(guardHandler);
        }
      }
    }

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
  eventSource.on(eventTypes.GENERATION_ENDED, () => void onGenerationEnded('done'));
  eventSource.on(eventTypes.GENERATION_STOPPED, () => void onGenerationEnded('stopped'));
  eventSource.on(eventTypes.CHAT_CHANGED, () => cleanupSession());

  // 兜底轮询：至少等待 2500ms 跳过异步 pingServer 空窗期
  setInterval(() => {
    if (!state.active || !state.generating) return;
    if (Date.now() - state.startedAt < 2500) return;
    const stopBtn = document.getElementById('mes_stop');
    const isBodyGenerating = document.body.dataset.generating === 'true';
    const isBodySwiping = document.body.dataset.swiping === 'true';
    const stopVisible = stopBtn && getComputedStyle(stopBtn).display !== 'none';
    if (!isBodyGenerating && !isBodySwiping && !stopVisible) {
      void onGenerationEnded('stopped');
    }
  }, 1000);

  console.info(`[${EXT_ID}] v1.0.3 已加载：重Roll生成期间可自由向左翻阅旧消息`);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
