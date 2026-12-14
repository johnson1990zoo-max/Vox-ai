(() => {
  const STORAGE_KEY = 'vox_conversations_v1';
  const PREFS_KEY = 'vox_prefs_v1';

  const sidebar = document.getElementById('sidebar');
  const sidebarBackdrop = document.getElementById('sidebarBackdrop');
  const openSidebarBtn = document.getElementById('openSidebarBtn');
  const closeSidebarBtn = document.getElementById('closeSidebarBtn');
  const newChatBtn = document.getElementById('newChatBtn');
  const mobileNewChatBtn = document.getElementById('mobileNewChatBtn');
  const clearAllBtn = document.getElementById('clearAllBtn');
  const searchChatsInput = document.getElementById('searchChatsInput');
  const conversationList = document.getElementById('conversationList');

  const activeChatTitle = document.getElementById('activeChatTitle');
  const modeSelect = document.getElementById('modeSelect');
  const modelSelect = document.getElementById('modelSelect');
  const exportChatBtn = document.getElementById('exportChatBtn');
  const messagesContainer = document.getElementById('messagesContainer');
  const welcomeScreen = document.getElementById('welcomeScreen');
  const messagesList = document.getElementById('messagesList');

  const chatForm = document.getElementById('chatForm');
  const promptInput = document.getElementById('promptInput');
  const sendBtn = document.getElementById('sendBtn');
  const buildProjectBtn = document.getElementById('buildProjectBtn');
  const generateImageBtn = document.getElementById('generateImageBtn');
  const generateVideoBtn = document.getElementById('generateVideoBtn');
  const generateAiVideoBtn = document.getElementById('generateAiVideoBtn');
  const attachScreenshotBtn = document.getElementById('attachScreenshotBtn');
  const screenshotInput = document.getElementById('screenshotInput');
  const screenshotPreviews = document.getElementById('screenshotPreviews');
  const screenshotStatus = document.getElementById('screenshotStatus');
  const iconSend = sendBtn.querySelector('.icon-send');
  const iconStop = sendBtn.querySelector('.icon-stop');

  let conversations = [];
  let activeId = null;
  let renamingId = null;
  let editingMsgIndex = null;
  let isStreaming = false;
  let abortController = null;
  let searchQuery = '';
  let pendingScreenshots = [];
  const MAX_SCREENSHOTS = 4;
  const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
  const SUPPORTED_SCREENSHOT_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
  ]);

  if (window.marked) {
    window.marked.setOptions({ gfm: true, breaks: true });
  }

  function createId() {
    return (
      crypto?.randomUUID?.() ||
      `vox-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
  }

  function loadPreferences() {
    try {
      const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      if (prefs.mode && modeSelect.querySelector(`option[value="${prefs.mode}"]`)) {
        modeSelect.value = prefs.mode;
      }
      if (prefs.model && modelSelect.querySelector(`option[value="${prefs.model}"]`)) {
        modelSelect.value = prefs.model;
      }
    } catch {}
  }

  function savePreferences() {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ mode: modeSelect.value, model: modelSelect.value })
    );
  }

  // Generated images are kept in IndexedDB so they survive page reloads.
  const imageDb = (() => {
    let dbPromise = null;
    const open = () => {
      if (!window.indexedDB) return Promise.resolve(null);
      dbPromise ||= new Promise((resolve) => {
        const req = indexedDB.open('vox-media', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('images');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      });
      return dbPromise;
    };
    const run = async (mode, fn) => {
      const db = await open();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const store = db.transaction('images', mode).objectStore('images');
          const req = fn(store);
          req.onsuccess = () => resolve(req.result ?? null);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    };
    return {
      put: (id, blob) => run('readwrite', (store) => store.put(blob, id)),
      get: (id) => run('readonly', (store) => store.get(id)),
    };
  })();

  async function restoreSavedImages() {
    let changed = false;
    for (const conversation of conversations) {
      for (const message of conversation.messages) {
        if (message.mediaType === 'image' && message.mediaId && !message.mediaUrl) {
          const blob = await imageDb.get(message.mediaId);
          if (blob) {
            message.mediaUrl = URL.createObjectURL(blob);
            message.mediaUnavailable = false;
            changed = true;
          }
        }
      }
    }
    if (changed) renderMessages();
  }

  function loadConversations() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed) && parsed.length > 0) {
        conversations = parsed;
        activeId = conversations[0].id;
        return;
      }
    } catch {}
    const fresh = makeConversation();
    conversations = [fresh];
    activeId = fresh.id;
  }

  function saveConversations() {
    const storedConversations = conversations.map((conversation) => ({
      ...conversation,
      messages: conversation.messages.map(({ mediaUrl, images, ...message }) => ({
        ...message,
        ...(mediaUrl && !message.mediaId ? { mediaUnavailable: true } : {}),
        ...(images?.length ? { imageUnavailable: true } : {}),
      })),
    }));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(storedConversations));
  }

  function makeConversation() {
    return {
      id: createId(),
      title: 'New conversation',
      updatedAt: Date.now(),
      messages: [],
    };
  }

  function getActiveConversation() {
    return conversations.find((c) => c.id === activeId) || conversations[0];
  }

  function deriveTitle(text) {
    const cleaned = text.replace(/\s+/g, ' ').trim();
    return cleaned.length > 42 ? `${cleaned.slice(0, 42)}…` : cleaned || 'New conversation';
  }

  function escapeHtml(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function extractMath(text) {
    const items = [];
    const stash = (tex, display) => {
      items.push({ tex, display });
      return `@@VOXMATH${items.length - 1}@@`;
    };
    // Keep code untouched.
    const codeParts = [];
    let out = text.replace(/```[\s\S]*?```|`[^`\n]*`/g, (m) => {
      codeParts.push(m);
      return `@@VOXCODE${codeParts.length - 1}@@`;
    });
    out = out
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => stash(t, true))
      .replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => stash(t, true))
      .replace(/\\\(([\s\S]+?)\\\)/g, (_, t) => stash(t, false))
      .replace(/(?<![\\$\w])\$(?!\s)([^$\n]+?)(?<!\s)\$(?![\d$])/g, (_, t) =>
        stash(t, false)
      );
    out = out.replace(/@@VOXCODE(\d+)@@/g, (_, i) => codeParts[Number(i)]);
    return { text: out, items };
  }

  function restoreMath(html, items) {
    return html.replace(/@@VOXMATH(\d+)@@/g, (match, i) => {
      const item = items[Number(i)];
      if (!item) return match;
      if (!window.katex) return escapeHtml(item.tex);
      try {
        return window.katex.renderToString(item.tex.trim(), {
          displayMode: item.display,
          throwOnError: false,
          output: 'html',
        });
      } catch {
        return escapeHtml(item.tex);
      }
    });
  }

  function renderMarkdown(rawText) {
    if (!rawText) return '';

    rawText = rawText.replace(/\s*\[\[(?:v(?:o(?:x(?::[\s\S]*)?)?)?)?$/, '');
    if (!rawText) return '';
    const math = extractMath(rawText);
    let html;
    if (window.marked && window.DOMPurify) {
      html = window.DOMPurify.sanitize(window.marked.parse(math.text), {
        ADD_ATTR: ['target', 'rel'],
      });
    } else {
      html = `<p>${escapeHtml(math.text).replace(/\n/g, '<br>')}</p>`;
    }
    html = restoreMath(html, math.items);

    const template = document.createElement('template');
    template.innerHTML = html;

    template.content.querySelectorAll('a').forEach((link) => {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    });

    template.content.querySelectorAll('pre').forEach((pre) => {
      const codeEl = pre.querySelector('code');
      const langClass = Array.from(codeEl?.classList || []).find((c) =>
        c.startsWith('language-')
      );
      const lang = langClass ? langClass.replace('language-', '') : 'text';

      if (codeEl && window.hljs) {
        if (lang !== 'text' && window.hljs.getLanguage(lang)) {
          codeEl.innerHTML = window.hljs.highlight(codeEl.textContent, {
            language: lang,
          }).value;
        } else {
          codeEl.innerHTML = window.hljs.highlightAuto(codeEl.textContent).value;
        }
      }

      const wrapper = document.createElement('div');
      wrapper.className = 'code-block-wrap';

      const header = document.createElement('div');
      header.className = 'code-block-header';

      const label = document.createElement('span');
      label.textContent = lang;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'copy-code-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.dataset.code = codeEl ? codeEl.textContent : pre.textContent;

      header.append(label, copyBtn);
      pre.replaceWith(wrapper);
      wrapper.append(header, pre);
    });

    return template.innerHTML;
  }

  function renderSidebar() {
    const filtered = conversations.filter((c) =>
      c.title.toLowerCase().includes(searchQuery.toLowerCase())
    );

    conversationList.innerHTML = '';

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-history';
      empty.textContent = searchQuery
        ? 'No matching conversations'
        : 'No saved conversations yet';
      conversationList.appendChild(empty);
      return;
    }

    filtered.forEach((conv) => {
      const row = document.createElement('div');
      row.className = `conv-item${conv.id === activeId ? ' active' : ''}`;
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');

      if (renamingId === conv.id) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'conv-rename-input';
        input.value = conv.title;
        input.maxLength = 80;

        let cancelled = false;
        const commitRename = () => {
          if (cancelled) return;
          const next = input.value.trim();
          if (next) conv.title = next;
          renamingId = null;
          saveConversations();
          renderSidebar();
          activeChatTitle.textContent = getActiveConversation().title;
        };

        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitRename();
          } else if (e.key === 'Escape') {
            cancelled = true;
            renamingId = null;
            renderSidebar();
          }
        });
        input.addEventListener('blur', commitRename);
        row.appendChild(input);
        conversationList.appendChild(row);
        requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
        return;
      }

      const titleSpan = document.createElement('span');
      titleSpan.className = 'conv-title';
      titleSpan.textContent = conv.title;

      const actions = document.createElement('div');
      actions.className = 'conv-actions';

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'conv-action-btn';
      renameBtn.title = 'Rename conversation';
      renameBtn.setAttribute('aria-label', `Rename ${conv.title}`);
      renameBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4 12.5-12.5z" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      `;

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'conv-action-btn danger';
      delBtn.title = 'Delete conversation';
      delBtn.setAttribute('aria-label', `Delete ${conv.title}`);
      delBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M18 6L6 18M6 6l12 12" stroke-linecap="round"/>
        </svg>
      `;

      row.addEventListener('click', (e) => {
        if (e.target.closest('.conv-actions')) return;
        switchConversation(conv.id);
      });

      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          switchConversation(conv.id);
        }
      });

      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        renamingId = conv.id;
        renderSidebar();
      });

      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteConversation(conv.id);
      });

      actions.append(renameBtn, delBtn);
      row.append(titleSpan, actions);
      conversationList.appendChild(row);
    });
  }function createMessageNode(msg, index, isLastAssistant) {
    const row = document.createElement('div');
    row.className = `message-row ${msg.role === 'user' ? 'user' : 'assistant'}${
      msg.isError ? ' error' : ''
    }`;

    if (msg.role === 'user') {
      const wrap = document.createElement('div');
      wrap.className = 'user-msg-wrap';

      if (editingMsgIndex === index) {
        const editBox = document.createElement('div');
        editBox.className = 'edit-box';

        const ta = document.createElement('textarea');
        ta.rows = 3;
        ta.value = msg.text;

        const btns = document.createElement('div');
        btns.className = 'edit-box-btns';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'edit-btn-cancel';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
          editingMsgIndex = null;
          renderMessages();
        });

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'edit-btn-save';
        saveBtn.textContent = 'Save & Send';
        saveBtn.addEventListener('click', () => editAndResend(index, ta.value));

        btns.append(cancelBtn, saveBtn);
        editBox.append(ta, btns);
        wrap.appendChild(editBox);
        row.appendChild(wrap);
        requestAnimationFrame(() => ta.focus());
        return row;
      }

      const bubble = document.createElement('div');
      bubble.className = 'message-bubble';
      bubble.textContent = msg.text;
      wrap.appendChild(bubble);

      if (msg.images?.length) {
        const previews = document.createElement('div');
        previews.className = 'message-screenshot-previews';
        msg.images.forEach((image) => {
          const preview = document.createElement('img');
          preview.src = image.previewUrl;
          preview.alt = image.name || 'Screenshot attached to message';
          preview.loading = 'lazy';
          previews.appendChild(preview);
        });
        wrap.appendChild(previews);
      } else if (msg.imageUnavailable) {
        const notice = document.createElement('p');
        notice.className = 'media-unavailable-notice';
        notice.textContent =
          'Screenshot attachments are only kept for this browser session. Reattach the screenshot to ask follow-up questions.';
        wrap.appendChild(notice);
      }

      if (!isStreaming) {
        const actions = document.createElement('div');
        actions.className = 'user-msg-actions';

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'msg-action-btn';
        editBtn.textContent = 'Edit';
        editBtn.addEventListener('click', () => {
          editingMsgIndex = index;
          renderMessages();
        });

        actions.appendChild(editBtn);
        wrap.appendChild(actions);
      }

      row.appendChild(wrap);
      return row;
    }

    const avatar = document.createElement('div');
    avatar.className = 'avatar avatar-vox';
    avatar.textContent = 'V';

    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'message-body-wrap';

    const bubble = document.createElement('div');
    bubble.className = 'message-bubble markdown-body';

    if (!msg.text && isStreaming && isLastAssistant) {
      avatar.classList.add('thinking');
      bubble.innerHTML = `<div class="typing-dots"><span></span><span></span><span></span></div>`;
    } else {
      bubble.innerHTML = renderMarkdown(msg.text);
    }

    bodyWrap.appendChild(bubble);

    if (msg.mediaType === 'image' && !msg.mediaUrl && msg.isGenerating) {
      const progress = document.createElement('div');
      progress.className = 'image-progress';
      progress.setAttribute('role', 'status');
      const stage = msg.progressStage || 0;
      const stages = IMAGE_STAGES;
      progress.innerHTML =
        '<div class="image-progress-track"><div class="image-progress-bar"></div></div>' +
        `<p class="image-progress-text">${escapeHtml(stages[Math.min(stage, stages.length - 1)])}</p>`;
      bodyWrap.appendChild(progress);
    } else if (msg.mediaUrl && msg.mediaType === 'image') {
      const figure = document.createElement('figure');
      figure.className = 'generated-figure';
      const image = document.createElement('img');
      image.className = 'generated-image';
      image.src = msg.mediaUrl;
      image.alt = msg.imagePrompt ? `Image generated by Vox AI: ${msg.imagePrompt.slice(0, 120)}` : 'Image generated by Vox AI';
      image.loading = 'lazy';
      image.addEventListener('click', () => window.open(msg.mediaUrl, '_blank', 'noopener'));
      const bar = document.createElement('div');
      bar.className = 'image-actions';
      const save = document.createElement('a');
      save.className = 'media-download-link image-save-btn';
      save.href = msg.mediaUrl;
      save.download = `vox-ai-image-${Date.now()}.png`;
      save.textContent = 'Save image';
      const open = document.createElement('a');
      open.className = 'media-download-link';
      open.href = msg.mediaUrl;
      open.target = '_blank';
      open.rel = 'noopener';
      open.textContent = 'Open full size';
      bar.append(save, open);
      figure.append(image, bar);
      bodyWrap.appendChild(figure);
    } else if (msg.mediaUrl && msg.mediaType === 'video') {
      const video = document.createElement('video');
      video.className = 'generated-video';
      video.src = msg.mediaUrl;
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';

      const download = document.createElement('a');
      download.className = 'media-download-link';
      download.href = msg.mediaUrl;
      download.download = `vox-video.${msg.videoExt || 'mp4'}`;
      download.textContent = 'Download video';

      bodyWrap.append(video, download);
    } else if (msg.mediaUrl && msg.mediaType === 'project') {
      const download = document.createElement('a');
      download.className = 'media-download-link';
      download.href = msg.mediaUrl;
      download.download = msg.projectFilename || 'vox-app.zip';
      download.textContent = `Download project ZIP (${download.download})`;
      bodyWrap.appendChild(download);
    } else if (msg.mediaUnavailable && !msg.mediaId) {
      const notice = document.createElement('p');
      notice.className = 'media-unavailable-notice';
      notice.textContent =
        msg.mediaType === 'project'
          ? 'This download was only available in the previous browser session. Build the project again to download it.'
          : 'This media preview was only available in the previous browser session. Generate it again to view or download it.';
      bodyWrap.appendChild(notice);
    }

    if (msg.text && !(isStreaming && isLastAssistant)) {
      const actions = document.createElement('div');
      actions.className = 'message-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'msg-action-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        await navigator.clipboard.writeText(msg.text);
        copyBtn.textContent = 'Copied!';
        setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
      });
      actions.appendChild(copyBtn);

      if (isLastAssistant && !msg.mediaType) {
        const regenBtn = document.createElement('button');
        regenBtn.type = 'button';
        regenBtn.className = 'msg-action-btn';
        regenBtn.textContent = 'Regenerate';
        regenBtn.addEventListener('click', () => regenerateLastResponse(index));
        actions.appendChild(regenBtn);
      }

      bodyWrap.appendChild(actions);
    }

    row.append(avatar, bodyWrap);
    return row;
  }

  function renderMessages() {
    const conv = getActiveConversation();
    activeChatTitle.textContent = conv.title;
    exportChatBtn.disabled = conv.messages.length === 0;
    messagesList.innerHTML = '';

    if (conv.messages.length === 0) {
      welcomeScreen.classList.remove('hidden');
      return;
    }

    welcomeScreen.classList.add('hidden');
    conv.messages.forEach((msg, idx) => {
      const isLastAssistant =
        msg.role === 'model' && idx === conv.messages.length - 1;
      messagesList.appendChild(createMessageNode(msg, idx, isLastAssistant));
    });

    scrollToBottom();
  }

  function scrollToBottom() {
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  function updateComposerState() {
    const hasPrompt = promptInput.value.trim().length > 0;
    const canSend = hasPrompt || pendingScreenshots.length > 0;
    attachScreenshotBtn.disabled = isStreaming;
    if (isStreaming) {
      sendBtn.disabled = false;
      sendBtn.setAttribute('aria-label', 'Stop generating');
      iconSend?.classList.add('hidden');
      iconStop?.classList.remove('hidden');
    } else {
      sendBtn.disabled = !canSend;
      sendBtn.setAttribute('aria-label', 'Send message');
      iconSend?.classList.remove('hidden');
      iconStop?.classList.add('hidden');
    }
    const mediaDisabled =
      isStreaming || !hasPrompt || pendingScreenshots.length > 0;
    if (buildProjectBtn) buildProjectBtn.disabled = mediaDisabled;
    if (generateImageBtn) generateImageBtn.disabled = mediaDisabled;
    if (generateVideoBtn) generateVideoBtn.disabled = isStreaming;
    if (generateAiVideoBtn) generateAiVideoBtn.disabled = isStreaming;
  }

  function autoResizeInput() {
    promptInput.style.height = 'auto';
    promptInput.style.height = `${Math.min(promptInput.scrollHeight, 180)}px`;
    updateComposerState();
  }

  function renderScreenshotPreviews() {
    screenshotPreviews.innerHTML = '';
    screenshotPreviews.classList.toggle('hidden', pendingScreenshots.length === 0);

    pendingScreenshots.forEach((image, index) => {
      const item = document.createElement('div');
      item.className = 'screenshot-preview-item';

      const preview = document.createElement('img');
      preview.src = image.previewUrl;
      preview.alt = image.name;
      preview.title = image.name;

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'screenshot-remove-btn';
      removeBtn.dataset.index = String(index);
      removeBtn.setAttribute('aria-label', `Remove ${image.name}`);
      removeBtn.textContent = 'Remove';

      item.append(preview, removeBtn);
      screenshotPreviews.appendChild(item);
    });

    updateComposerState();
  }

  function readScreenshot(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => {
        if (typeof reader.result !== 'string') {
          reject(new Error('The image could not be read.'));
          return;
        }
        const separator = reader.result.indexOf(',');
        if (separator < 0) {
          reject(new Error('The image data was invalid.'));
          return;
        }
        resolve({
          name: file.name.slice(0, 120) || 'Screenshot',
          mimeType: file.type,
          data: reader.result.slice(separator + 1),
          previewUrl: URL.createObjectURL(file),
        });
      });
      reader.addEventListener('error', () => {
        reject(reader.error || new Error('The image could not be read.'));
      });
      reader.readAsDataURL(file);
    });
  }

  async function addScreenshots(files) {
    const selectedFiles = Array.from(files);
    screenshotStatus.textContent = '';

    for (const file of selectedFiles) {
      if (pendingScreenshots.length >= MAX_SCREENSHOTS) {
        screenshotStatus.textContent = `Attach up to ${MAX_SCREENSHOTS} screenshots per message.`;
        break;
      }
      if (!SUPPORTED_SCREENSHOT_TYPES.has(file.type)) {
        screenshotStatus.textContent = 'Choose a PNG, JPEG, or WebP screenshot.';
        continue;
      }
      if (file.size > MAX_SCREENSHOT_BYTES) {
        screenshotStatus.textContent = 'Each screenshot must be 4 MB or smaller.';
        continue;
      }

      try {
        pendingScreenshots.push(await readScreenshot(file));
      } catch (err) {
        screenshotStatus.textContent = err.message || 'The screenshot could not be read.';
      }
    }

    renderScreenshotPreviews();
  }

  function openMobileSidebar() {
    sidebar?.classList.add('open');
    sidebarBackdrop?.classList.add('visible');
  }

  function closeMobileSidebar() {
    sidebar?.classList.remove('open');
    sidebarBackdrop?.classList.remove('visible');
  }

  function startNewConversation() {
    if (isStreaming) stopStreaming();
    editingMsgIndex = null;

    const current = getActiveConversation();
    if (current && current.messages.length === 0) {
      closeMobileSidebar();
      promptInput.focus();
      return;
    }

    const fresh = makeConversation();
    conversations.unshift(fresh);
    activeId = fresh.id;
    saveConversations();
    renderSidebar();
    renderMessages();
    closeMobileSidebar();
    promptInput.focus();
  }

  function switchConversation(id) {
    if (id === activeId) {
      closeMobileSidebar();
      return;
    }
    if (isStreaming) stopStreaming();
    editingMsgIndex = null;
    activeId = id;
    renderSidebar();
    renderMessages();
    closeMobileSidebar();
  }

  function revokeMediaMessages(messages) {
    messages.forEach((message) => {
      if (message.mediaUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(message.mediaUrl);
        delete message.mediaUrl;
      }
      message.images?.forEach((image) => {
        if (image.previewUrl?.startsWith('blob:')) {
          URL.revokeObjectURL(image.previewUrl);
        }
      });
    });
  }

  function deleteConversation(id) {
    if (isStreaming && id === activeId) stopStreaming();
    const deletedConversation = conversations.find((c) => c.id === id);
    if (deletedConversation) revokeMediaMessages(deletedConversation.messages);
    conversations = conversations.filter((c) => c.id !== id);
    if (conversations.length === 0) {
      conversations = [makeConversation()];
    }
    if (!conversations.some((c) => c.id === activeId)) {
      activeId = conversations[0].id;
    }
    saveConversations();
    renderSidebar();
    renderMessages();
  }

  function clearAllConversations() {
    if (!confirm('Clear all saved conversations? This cannot be undone.')) return;
    if (isStreaming) stopStreaming();
    conversations.forEach((conversation) =>
      revokeMediaMessages(conversation.messages)
    );
    const fresh = makeConversation();
    conversations = [fresh];
    activeId = fresh.id;
    saveConversations();
    renderSidebar();
    renderMessages();
    closeMobileSidebar();
  }

  function exportActiveConversation() {
    const conv = getActiveConversation();
    if (!conv || conv.messages.length === 0) return;

    const lines = [`# ${conv.title}\n`];
    conv.messages.forEach((m) => {
      const speaker = m.role === 'user' ? 'You' : 'Vox';
      lines.push(`## ${speaker}\n\n${m.text}\n`);
    });

    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slug = conv.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    a.href = url;
    a.download = `${slug || 'vox-conversation'}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }function stopStreaming() {
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    isStreaming = false;
    updateComposerState();
  }

  function openVideoStudio(text) {
    if (!window.VoxVideoMaker) return;
    const conversationId = getActiveConversation().id;
    window.VoxVideoMaker.open({
      text,
      onDone: (result) => {
        const conv =
          conversations.find((item) => item.id === conversationId) || getActiveConversation();
        const prompt = (result.text || '').trim() || 'Animated video from my images';
        conv.messages.push({ role: 'user', text: `Create a video: ${prompt.slice(0, 500)}` });
        conv.messages.push({
          role: 'model',
          text: result.cinematic
            ? `Here is your cinematic video (${result.ext.toUpperCase()}). It's a stylized, procedurally rendered sequence made in your browser, not photorealistic footage.`
            : `Here is your animated video (${result.ext.toUpperCase()}), rendered in your browser.`,
          mediaType: 'video',
          mediaUrl: result.url,
          videoExt: result.ext,
        });
        if (conv.messages.length === 2) conv.title = deriveTitle(prompt);
        conv.updatedAt = Date.now();
        conversations = [conv, ...conversations.filter((item) => item.id !== conv.id)];
        saveConversations();
        if (promptInput.value.trim() === text?.trim()) {
          promptInput.value = '';
          autoResizeInput();
        }
        renderSidebar();
        renderMessages();
        updateComposerState();
      },
    });
  }

  const IMAGE_STAGES = ['Understanding your prompt…', 'Composing the scene…', 'Rendering details and lighting…', 'Finishing touches…'];

  function openAiVideo(text) {
    if (!window.VoxAIVideo) return;
    const conversationId = getActiveConversation().id;
    window.VoxAIVideo.open({
      text,
      onDone: (result) => {
        const conv =
          conversations.find((item) => item.id === conversationId) || getActiveConversation();
        conv.messages.push({ role: 'user', text: `Generate an AI video: ${result.prompt.slice(0, 500)}` });
        conv.messages.push({
          role: 'model',
          text: `Here is your AI-generated ${result.aspectRatio === '9:16' ? 'portrait' : 'landscape'} video${result.fromImage ? ' (animated from your image)' : ''}. It was generated by Google's Gemini Omni model and carries an invisible SynthID watermark.`,
          mediaType: 'video',
          mediaUrl: result.url,
          videoExt: 'mp4',
        });
        if (conv.messages.length === 2) conv.title = deriveTitle(result.prompt);
        conv.updatedAt = Date.now();
        conversations = [conv, ...conversations.filter((item) => item.id !== conv.id)];
        saveConversations();
        renderSidebar();
        renderMessages();
        updateComposerState();
      },
    });
  }

  async function generateMedia(type, options = {}) {
    const prompt = options.prompt || promptInput.value.trim();
    if (!prompt || (isStreaming && !options.fromChat)) return;

    editingMsgIndex = null;
    const conv = getActiveConversation();
    if (conv.messages.length === 0) {
      conv.title = deriveTitle(prompt);
    }

    if (!options.fromChat) conv.messages.push({ role: 'user', text: prompt });
    const assistantMsg = {
      role: 'model',
      text: type === 'video'
        ? 'Generating your video. This may take a few minutes…'
        : 'Generating your image…',
      mediaType: type,
      ...(type === 'image' ? { isGenerating: true, progressStage: 0, imagePrompt: prompt.slice(0, 500) } : {}),
    };
    conv.messages.push(assistantMsg);
    conv.updatedAt = Date.now();
    conversations = [conv, ...conversations.filter((item) => item.id !== conv.id)];
    saveConversations();
    if (!options.fromChat) {
      promptInput.value = '';
      autoResizeInput();
    }
    isStreaming = true;
    updateComposerState();
    renderSidebar();
    renderMessages();
    const requestController = new AbortController();
    abortController = requestController;
    const stageTimer =
      type === 'image'
        ? setInterval(() => {
            if (assistantMsg.progressStage < IMAGE_STAGES.length - 1) {
              assistantMsg.progressStage += 1;
              if (activeId === conv.id) renderMessages();
            }
          }, 3500)
        : null;

    try {
      const response = await fetch(`/api/media/${type}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
        signal: requestController.signal,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `Server error (${response.status})`);
      }

      let mediaBlob;
      if (type === 'image') {
        const result = await response.json();
        const binary = Uint8Array.from(atob(result.data), (char) => char.charCodeAt(0));
        mediaBlob = new Blob([binary], { type: result.mimeType || 'image/png' });
        assistantMsg.text = result.text || 'Here is your image. Save it or open it full size below.';
        assistantMsg.mediaId = createId();
        imageDb.put(assistantMsg.mediaId, mediaBlob);
      } else {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let eventBuffer = '';
        let videoUrl = null;

        const handleVideoEvent = (rawEvent) => {
          const data = rawEvent
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (!data) return;

          const event = JSON.parse(data);
          if (event.type === 'status') {
            assistantMsg.text = event.text;
            if (activeId === conv.id) renderMessages();
          } else if (event.type === 'error') {
            throw new Error(event.error);
          } else if (event.type === 'done') {
            videoUrl = event.url;
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          eventBuffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          const events = eventBuffer.split('\n\n');
          eventBuffer = events.pop() || '';
          events.forEach(handleVideoEvent);
        }
        if (eventBuffer.trim()) handleVideoEvent(eventBuffer);
        if (!videoUrl) throw new Error('Video generation ended without a video.');

        const videoResponse = await fetch(videoUrl, { signal: requestController.signal });
        if (!videoResponse.ok) {
          const errorData = await videoResponse.json().catch(() => ({}));
          throw new Error(errorData.error || `Video download failed (${videoResponse.status})`);
        }
        mediaBlob = await videoResponse.blob();
        assistantMsg.text = 'Video generated.';
      }

      assistantMsg.mediaUrl = URL.createObjectURL(mediaBlob);
    } catch (err) {
      assistantMsg.isError = err.name !== 'AbortError';
      assistantMsg.text = err.name === 'AbortError'
        ? 'Generation cancelled.'
        : err.message || 'Media generation failed. Please try again.';
    } finally {
      if (stageTimer) clearInterval(stageTimer);
      assistantMsg.isGenerating = false;
      const ownsRequest = abortController === requestController;
      if (ownsRequest) {
        abortController = null;
        isStreaming = false;
      }
      conv.updatedAt = Date.now();
      saveConversations();
      if (ownsRequest) updateComposerState();
      renderSidebar();
      if (activeId === conv.id) renderMessages();
    }
  }

  async function generateProject(options = {}) {
    const prompt = options.prompt || promptInput.value.trim();
    if (!prompt || (isStreaming && !options.fromChat)) return;

    editingMsgIndex = null;
    const conv = getActiveConversation();
    if (conv.messages.length === 0) {
      conv.title = deriveTitle(prompt);
    }

    if (!options.fromChat) conv.messages.push({ role: 'user', text: prompt });
    const assistantMsg = {
      role: 'model',
      text: 'Building your app project. This may take a moment…',
      mediaType: 'project',
    };
    conv.messages.push(assistantMsg);
    conv.updatedAt = Date.now();
    conversations = [conv, ...conversations.filter((item) => item.id !== conv.id)];
    saveConversations();
    if (!options.fromChat) {
      promptInput.value = '';
      autoResizeInput();
    }
    isStreaming = true;
    updateComposerState();
    renderSidebar();
    renderMessages();
    const requestController = new AbortController();
    abortController = requestController;

    try {
      const response = await fetch('/api/build-app', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
        signal: requestController.signal,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `Server error (${response.status})`);
      }

      if (!response.headers.get('content-type')?.includes('application/zip')) {
        throw new Error('Vox returned an invalid project archive. Please try again.');
      }

      const archive = await response.blob();
      assistantMsg.mediaUrl = URL.createObjectURL(archive);
      assistantMsg.projectFilename =
        response.headers.get('x-project-filename') || 'vox-app.zip';
      assistantMsg.text = 'Your project is ready to download.';
    } catch (err) {
      assistantMsg.isError = err.name !== 'AbortError';
      assistantMsg.text = err.name === 'AbortError'
        ? 'Project generation cancelled.'
        : err.message || 'Project generation failed. Please try again.';
    } finally {
      const ownsRequest = abortController === requestController;
      if (ownsRequest) {
        abortController = null;
        isStreaming = false;
      }
      conv.updatedAt = Date.now();
      saveConversations();
      if (ownsRequest) updateComposerState();
      renderSidebar();
      if (activeId === conv.id) renderMessages();
    }
  }

  async function sendMessage(text) {
    const trimmed = text.trim();
    if ((!trimmed && pendingScreenshots.length === 0) || isStreaming) return;

    editingMsgIndex = null;
    const conv = getActiveConversation();
    const attachedImages = pendingScreenshots;
    const messageText = trimmed || 'Please describe the attached screenshot.';
    pendingScreenshots = [];
    screenshotStatus.textContent = '';

    if (conv.messages.length === 0) {
      conv.title = deriveTitle(messageText);
    }

    conv.messages.push({
      role: 'user',
      text: messageText,
      ...(attachedImages.length ? { images: attachedImages } : {}),
    });
    conv.updatedAt = Date.now();

    conversations = [conv, ...conversations.filter((c) => c.id !== conv.id)];
    saveConversations();

    promptInput.value = '';
    renderScreenshotPreviews();
    autoResizeInput();

    await streamAssistantReply(conv);
  }

  async function editAndResend(userIndex, nextText) {
    const trimmed = nextText.trim();
    if (!trimmed || isStreaming) return;

    const conv = getActiveConversation();
    editingMsgIndex = null;
    revokeMediaMessages(conv.messages.slice(userIndex));
    conv.messages = conv.messages.slice(0, userIndex);
    conv.messages.push({ role: 'user', text: trimmed });
    if (userIndex === 0) {
      conv.title = deriveTitle(trimmed);
    }
    conv.updatedAt = Date.now();
    saveConversations();
    await streamAssistantReply(conv);
  }

  async function regenerateLastResponse(assistantIndex) {
    if (isStreaming) return;
    const conv = getActiveConversation();
    if (assistantIndex < 1) return;
    revokeMediaMessages(conv.messages.slice(assistantIndex));
    conv.messages = conv.messages.slice(0, assistantIndex);
    saveConversations();
    await streamAssistantReply(conv);
  }

  async function streamAssistantReply(conv) {
    isStreaming = true;
    updateComposerState();

    const assistantMsg = { role: 'model', text: '', isError: false };
    conv.messages.push(assistantMsg);
    renderSidebar();
    renderMessages();

    const requestController = new AbortController();
    abortController = requestController;

    try {
      const payloadMessages = conv.messages
        .slice(0, -1)
        .filter((m) => !m.isError)
        .slice(-12);
      const selectedImages = payloadMessages
        .flatMap((message, messageIndex) =>
          message.role === 'user'
            ? (message.images || []).map((image) => ({ image, messageIndex }))
            : []
        )
        .slice(-MAX_SCREENSHOTS);
      const imagesByMessage = new Map();
      selectedImages.forEach(({ image, messageIndex }) => {
        const images = imagesByMessage.get(messageIndex) || [];
        images.push({ mimeType: image.mimeType, data: image.data });
        imagesByMessage.set(messageIndex, images);
      });
      const requestMessages = payloadMessages.map((message, messageIndex) => ({
        role: message.role,
        text: message.text,
        ...(imagesByMessage.has(messageIndex)
          ? { images: imagesByMessage.get(messageIndex) }
          : {}),
      }));

      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: requestMessages,
          model: modelSelect.value,
          mode: modeSelect.value,
        }),
        signal: requestController.signal,
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || `Server error (${response.status})`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';

      const lastBubble = messagesList.lastElementChild?.querySelector('.message-bubble');
      const lastAvatar = messagesList.lastElementChild?.querySelector('.avatar-vox');

      const handleEvent = (rawEvent) => {
        const dataLines = rawEvent
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());

        if (dataLines.length === 0) return;
        const payload = dataLines.join('\n').trim();
        if (!payload || payload === '[DONE]') return;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }

        if (parsed.error) {
          throw new Error(parsed.error);
        }

        const chunk = parsed.text ?? parsed.delta ?? parsed.content ?? '';
        if (!chunk) return;

        assistantMsg.text += chunk;
        lastAvatar?.classList.remove('thinking');
        if (lastBubble) {
          lastBubble.innerHTML = renderMarkdown(assistantMsg.text);
        }
        scrollToBottom();
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        sseBuffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        const events = sseBuffer.split('\n\n');
        sseBuffer = events.pop() || '';

        for (const rawEvent of events) {
          handleEvent(rawEvent);
        }
      }

      if (sseBuffer.trim()) {
        handleEvent(sseBuffer);
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        assistantMsg.isError = true;
        assistantMsg.text = err.message || 'Something went wrong. Please try again.';
      }
    } finally {
      const ownsRequest = abortController === requestController;
      if (ownsRequest) {
        abortController = null;
        isStreaming = false;
      }

      const actionMatch = assistantMsg.isError
        ? null
        : assistantMsg.text.match(/\[\[vox:(image|video|project):\s*([\s\S]*?)\]\]/);
      if (actionMatch) {
        assistantMsg.text = assistantMsg.text
          .replace(/\s*\[\[vox:[\s\S]*$/, '')
          .trim();
      }

      if (!assistantMsg.text) {
        const idx = conv.messages.indexOf(assistantMsg);
        if (idx !== -1) conv.messages.splice(idx, 1);
      }

      conv.updatedAt = Date.now();
      saveConversations();
      if (ownsRequest) updateComposerState();
      renderSidebar();
      if (activeId === conv.id) renderMessages();

      if (actionMatch && ownsRequest && activeId === conv.id) {
        const [, kind, actionPrompt] = actionMatch;
        const options = { prompt: actionPrompt.trim(), fromChat: true };
        if (kind === 'project') generateProject(options);
        else if (kind === 'video') openAiVideo(options.prompt);
        else generateMedia(kind, options);
      }
    }
  }

  messagesList.addEventListener('click', async (e) => {
    const btn = e.target.closest('.copy-code-btn');
    if (!btn) return;
    await navigator.clipboard.writeText(btn.dataset.code || '');
    btn.textContent = 'Copied!';
    setTimeout(() => (btn.textContent = 'Copy'), 1500);
  });

  welcomeScreen?.addEventListener('click', (e) => {
    const card = e.target.closest('[data-prompt]');
    if (card?.dataset.prompt) {
      const selectedMode = card.dataset.mode;
      if (selectedMode && modeSelect.querySelector(`option[value="${selectedMode}"]`)) {
        modeSelect.value = selectedMode;
        savePreferences();
      }
      sendMessage(card.dataset.prompt);
    }
  });

  chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (isStreaming) {
      stopStreaming();
    } else {
      sendMessage(promptInput.value);
    }
  });

  promptInput.addEventListener('input', autoResizeInput);
  promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!isStreaming && (promptInput.value.trim() || pendingScreenshots.length > 0)) {
        sendMessage(promptInput.value);
      }
    }
  });
  promptInput.addEventListener('paste', (e) => {
    const images = Array.from(e.clipboardData?.items || [])
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (images.length) {
      e.preventDefault();
      addScreenshots(images);
    }
  });

  attachScreenshotBtn?.addEventListener('click', () => screenshotInput.click());
  screenshotInput?.addEventListener('change', () => {
    addScreenshots(screenshotInput.files);
    screenshotInput.value = '';
  });
  screenshotPreviews?.addEventListener('click', (e) => {
    const button = e.target.closest('.screenshot-remove-btn');
    if (!button) return;
    const index = Number(button.dataset.index);
    const [image] = pendingScreenshots.splice(index, 1);
    if (image?.previewUrl) URL.revokeObjectURL(image.previewUrl);
    renderScreenshotPreviews();
  });

  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      startNewConversation();
    }
  });

  openSidebarBtn?.addEventListener('click', openMobileSidebar);
  closeSidebarBtn?.addEventListener('click', closeMobileSidebar);
  sidebarBackdrop?.addEventListener('click', closeMobileSidebar);

  newChatBtn?.addEventListener('click', startNewConversation);
  mobileNewChatBtn?.addEventListener('click', startNewConversation);
  clearAllBtn?.addEventListener('click', clearAllConversations);
  exportChatBtn?.addEventListener('click', exportActiveConversation);
  buildProjectBtn?.addEventListener('click', generateProject);
  generateImageBtn?.addEventListener('click', () => generateMedia('image'));
  generateVideoBtn?.addEventListener('click', () => openVideoStudio(promptInput.value));
  generateAiVideoBtn?.addEventListener('click', () => openAiVideo(promptInput.value));

  searchChatsInput?.addEventListener('input', (e) => {
    searchQuery = e.target.value;
    renderSidebar();
  });

  modeSelect?.addEventListener('change', savePreferences);
  modelSelect?.addEventListener('change', savePreferences);

  fetch('/api/models')
    .then(async (response) => {
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || `Model lookup failed (${response.status})`);
      }
      return data;
    })
    .then((data) => {
      const availableModels = Array.isArray(data.models) ? data.models : [];
      if (availableModels.length === 0) {
        throw new Error('No chat models are available to this API key.');
      }

      const preferredModel = modelSelect.value;
      modelSelect.replaceChildren();
      availableModels.forEach((model) => {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = model.displayName || model.id;
        modelSelect.appendChild(option);
      });
      modelSelect.value = availableModels.some((model) => model.id === preferredModel)
        ? preferredModel
        : data.defaultModel;
      savePreferences();
    })
    .catch((err) => {
      console.error('Vox could not load available chat models:', err);
    });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch((err) => {
        console.error('Vox service worker registration failed:', err);
      });
    });
  }

  loadPreferences();
  loadConversations();
  restoreSavedImages();
  renderSidebar();
  renderMessages();
  autoResizeInput();
})();
