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
  const configBanner = document.getElementById('configBanner');

  const messagesContainer = document.getElementById('messagesContainer');
  const welcomeScreen = document.getElementById('welcomeScreen');
  const messagesList = document.getElementById('messagesList');

  const chatForm = document.getElementById('chatForm');
  const promptInput = document.getElementById('promptInput');
  const sendBtn = document.getElementById('sendBtn');
  const iconSend = sendBtn.querySelector('.icon-send');
  const iconStop = sendBtn.querySelector('.icon-stop');

  let conversations = [];
  let activeId = null;
  let renamingId = null;
  let editingMsgIndex = null;
  let isStreaming = false;
  let abortController = null;
  let searchQuery = '';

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
    localStorage.setItem(STORAGE_KEY, JSON.stringify(conversations));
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

  function renderMarkdown(rawText) {
    if (!rawText) return '';

    let html;
    if (window.marked && window.DOMPurify) {
      html = window.DOMPurify.sanitize(window.marked.parse(rawText), {
        ADD_ATTR: ['target', 'rel'],
      });
    } else {
      html = `<p>${escapeHtml(rawText).replace(/\n/g, '<br>')}</p>`;
    }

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
  }

  function createMessageNode(msg, index, isLastAssistant) {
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

      if (isLastAssistant) {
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
    if (isStreaming) {
      sendBtn.disabled = false;
      sendBtn.setAttribute('aria-label', 'Stop generating');
      iconSend?.classList.add('hidden');
      iconStop?.classList.remove('hidden');
    } else {
      sendBtn.disabled = promptInput.value.trim().length === 0;
      sendBtn.setAttribute('aria-label', 'Send message');
      iconSend?.classList.remove('hidden');
      iconStop?.classList.add('hidden');
    }
  }

  function autoResizeInput() {
    promptInput.style.height = 'auto';
    promptInput.style.height = `${Math.min(promptInput.scrollHeight, 180)}px`;
    updateComposerState();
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

  function deleteConversation(id) {
    if (isStreaming && id === activeId) stopStreaming();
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
  }

  function stopStreaming() {
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    isStreaming = false;
    updateComposerState();
  }

  async function sendMessage(text) {
    const trimmed = text.trim();
    if (!trimmed || isStreaming) return;

    editingMsgIndex = null;
    const conv = getActiveConversation();

    if (conv.messages.length === 0) {
      conv.title = deriveTitle(trimmed);
    }

    conv.messages.push({ role: 'user', text: trimmed });
    conv.updatedAt = Date.now();

    conversations = [conv, ...conversations.filter((c) => c.id !== conv.id)];
    saveConversations();

    promptInput.value = '';
    autoResizeInput();

    await streamAssistantReply(conv);
  }

  async function editAndResend(userIndex, nextText) {
    const trimmed = nextText.trim();
    if (!trimmed || isStreaming) return;

    const conv = getActiveConversation();
    editingMsgIndex = null;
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

    abortController = new AbortController();

    try {
      const payloadMessages = conv.messages
        .slice(0, -1)
        .filter((m) => !m.isError)
        .map((m) => ({ role: m.role, text: m.text }));

      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: payloadMessages,
          model: modelSelect.value,
          mode: modeSelect.value,
        }),
        signal: abortController.signal,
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
          .s.createElement('button');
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

      if (isLastAssistant) {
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
    if (isStreaming) {
      sendBtn.disabled = false;
      sendBtn.setAttribute('aria-label', 'Stop generating');
      iconSend.classList.add('hidden');
      iconStop.classList.remove('hidden');
    } else {
      sendBtn.disabled = promptInput.value.trim().length === 0;
      sendBtn.setAttribute('aria-label', 'Send message');
      iconSend.classList.remove('hidden');
      iconStop.classList.add('hidden');
    }
  }

  function autoResizeInput() {
    promptInput.style.height = 'auto';
    promptInput.style.height = `${Math.min(promptInput.scrollHeight, 180)}px`;
    updateComposerState();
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

  function deleteConversation(id) {
    if (isStreaming && id === activeId) stopStreaming();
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
  }

  function stopStreaming() {
    abortController?.abort();
    abortController = null;
    isStreaming = false;
    updateComposerState();
    renderMessages();
  }

  async function sendMessage(text) {
    const trimmed = text.trim();
    if (!trimmed || isStreaming) return;

    editingMsgIndex = null;
    const conv = getActiveConversation();

    if (conv.messages.length === 0) {
      conv.title = deriveTitle(trimmed);
    }

    conv.messages.push({ role: 'user', text: trimmed });
    conv.updatedAt = Date.now();

    conversations = [conv, ...conversations.filter((c) => c.id !== conv.id)];
    saveConversations();

    promptInput.value = '';
    autoResizeInput();

    await streamAssistantReply(conv);
  }

  async function editAndResend(userIndex, nextText) {
    const trimmed = nextText.trim();
    if (!trimmed || isStreaming) return;

    const conv = getActiveConversation();
    editingMsgIndex = null;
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

    abortController = new AbortController();

    try {
      const payloadMessages = conv.messages
        .slice(0, -1)
        .filter((m) => !m.isError)
        .map((m) => ({ role: m.role, text: m.text }));

      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: payloadMessages,
          model: modelSelect.value,
          mode: modeSelect.value,
        }),
        signal: abortController.signal,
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

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        sseBuffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        const events = sseBuffer.split('\n\n');
        sseBuffer = events.pop() || '';

        for (const rawEvent of events) {
          const dataLine = rawEvent
            .split('\n')
            .find((line) => line.startsWith('data: '));
          if (!dat
