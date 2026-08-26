/* ═══════════════════════════════════════════════
   BLACK PAPA WhatsApp Web — ক্লায়েন্ট লজিক
   ═══════════════════════════════════════════════ */
(() => {
  'use strict';

  /* ---------- হেল্পার ---------- */
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const PHASES = {
    connected: { cls: 'ok', txt: 'কানেক্টেড' },
    connecting: { cls: 'warn', txt: 'কানেক্ট হচ্ছে…' },
    waiting_qr: { cls: 'warn', txt: 'QR অপেক্ষায়' },
    reconnecting: { cls: 'bad', txt: 'রি-কানেক্ট হচ্ছে…' },
    logged_out: { cls: 'bad', txt: 'লিংক করা নেই' }
  };

  const KIND_ICON = {
    image: '📷 ছবি', video: '🎬 ভিডিও', audio: '🎵 অডিও', voice: '🎤 ভয়েস',
    sticker: '️️স্টিকার', document: '📄 ফাইল', contact: '👤 কন্টাক্ট',
    location: '📍 লোকেশন', reaction: '🙃', deleted: '🚫 ডিলিট হয়েছে', unknown: '📎 মেসেজ'
  };
  const KIND_BN = {
    image: '📷 ছবি', video: '🎬 ভিডিও', audio: '🎵 অডিও', voice: '🎤 ভয়েস মেসেজ',
    sticker: '🎯 স্টিকার', document: '📄 ডকুমেন্ট', contact: '👤 কন্টাক্ট',
    location: '📍 লোকেশন', deleted: '🚫 এই মেসেজটি ডিলিট করা হয়েছে', reaction: 'রিঅ্যাকশন', unknown: '📎 মেসেজ'
  };

  const AV_COLORS = [
    ['#ff8a65', '#f4511e'], ['#4fc3f7', '#0288d1'], ['#aed581', '#558b2f'],
    ['#f48fb1', '#c2185b'], ['#ffd54f', '#ffa000'], ['#9575cd', '#512da8'],
    ['#4db6ac', '#00796b'], ['#ff9e80', '#ff6d00']
  ];
  const avColor = (jid) => {
    let h = 0;
    for (const ch of String(jid || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const [a, b] = AV_COLORS[h % AV_COLORS.length];
    return `linear-gradient(135deg, ${a}, ${b})`;
  };
  const initial = (name) => (String(name || '?').trim()[0] || '?').toUpperCase();

  function fmtTime(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleTimeString('bn-BD', { hour: '2-digit', minute: '2-digit', hour12: true });
  }
  function fmtDay(ts) {
    const d = new Date(ts), now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diff = (today - day) / 86400000;
    if (diff === 0) return 'আজ';
    if (diff === 1) return 'গতকাল';
    return d.toLocaleDateString('bn-BD', { day: 'numeric', month: 'long', year: 'numeric' });
  }
  function listTime(ts) {
    if (!ts) return '';
    const d = new Date(ts), now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return new Date(ts).toLocaleTimeString('bn-BD', { hour: '2-digit', minute: '2-digit', hour12: true });
    return d.toLocaleDateString('bn-BD', { day: '2-digit', month: '2-digit' });
  }

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2800);
  }

  /* ---------- অবস্থা ---------- */
  const state = {
    chats: [],
    messages: new Map(),   // jid -> Map(id -> msg)
    activeJid: null,
    status: null,
    me: null,
    filter: ''
  };
  let socket = null;
  let totalUnread = 0;
  let typingTimer = null;

  /* ---------- সকেট ---------- */
  function connectSocket() {
    socket = io({ transports: ['polling', 'websocket'], reconnectionDelayMax: 8000 });

    socket.on('connect', () => { });
    socket.on('connect_error', (err) => {
      if (String(err).includes('unauthorized')) location.replace('/');
    });

    socket.on('status', (s) => {
      state.status = s;
      if (s.me) state.me = s.me;
      renderStatus();
      renderPairModal();
      updateAdminPanel();
    });

    socket.on('chats', (chats) => {
      state.chats = chats || [];
      renderChatList();
      updateAdminPanel();
    });

    socket.on('chat-patch', (p) => {
      let chat = state.chats.find(c => c.id === p.id);
      if (!chat) {
        chat = { id: p.id, name: p.name || p.id, ts: p.ts || 0, lastText: '', lastKind: '', unread: 0 };
        state.chats.push(chat);
      }
      if (p.name) chat.name = p.name;
      if (p.ts && p.ts > (chat.ts || 0)) chat.ts = p.ts;
      if (p.lastText !== undefined) chat.lastText = p.lastText;
      if (p.lastKind !== undefined) chat.lastKind = p.lastKind;
      if (p.unread !== undefined) chat.unread = p.unread;
      renderChatList();
    });

    socket.on('message', (m) => {
      let map = state.messages.get(m.jid);
      if (!map) { map = new Map(); state.messages.set(m.jid, map); }
      const isNew = !map.has(m.id);
      map.set(m.id, m);
      // চ্যাট লিস্ট আপডেট
      let chat = state.chats.find(c => c.id === m.jid);
      if (!chat) {
        chat = { id: m.jid, name: m.jid, ts: 0, lastText: '', lastKind: '', unread: 0 };
        state.chats.push(chat);
      }
      chat.ts = Math.max(chat.ts || 0, m.ts);
      chat.lastKind = m.kind;
      chat.lastText = m.kind === 'text' ? m.text : '';
      if (isNew && !m.fromMe && m.jid !== state.activeJid) {
        chat.unread = (chat.unread || 0) + 1;
        beep();
      }
      renderChatList();
      if (m.jid === state.activeJid) appendMessage(m, true);
      updateTitle();
    });

    socket.on('message-update', (u) => {
      const map = state.messages.get(u.jid);
      if (map && map.has(u.id)) {
        const m = map.get(u.id);
        if (u.deleted) { m.kind = 'deleted'; m.text = ''; m.hasMedia = false; }
        if (u.status !== undefined) m.status = u.status;
        if (u.jid === state.activeJid) appendMessage(m, false);
      }
    });

    socket.on('presence', (p) => {
      if (p.jid !== state.activeJid) return;
      const el = $('chatPresence');
      if (!el) return;
      if (p.lastKnownPresence === 'available') el.textContent = 'অনলাইন';
      else if (p.lastKnownPresence === 'composing') el.textContent = 'টাইপ করছে…';
      else if (p.lastSeen) el.textContent = 'শেষ দেখা: ' + fmtTime(Number(p.lastSeen) * 1000);
      else el.textContent = 'অফলাইন';
    });
  }

  function updateTitle() {
    totalUnread = state.chats.reduce((a, c) => a + (c.unread || 0), 0);
    document.title = (totalUnread ? `(${totalUnread}) ` : '') + 'BLACK PAPA WhatsApp Web';
    $('footStat').textContent = `${state.chats.length} চ্যাট${totalUnread ? ` • ${totalUnread} আনরিড` : ''}`;
  }

  /* ---------- স্ট্যাটাস রেন্ডার ---------- */
  function renderStatus() {
    const pill = $('connPill');
    const s = state.status || {};
    let p = PHASES[s.phase] || PHASES.connecting;
    if (s.networkBlocked && s.phase !== 'connected') p = { cls: 'bad', txt: 'WhatsApp অ্যাক্সেস ব্লকড' };
    pill.className = 'conn-pill ' + p.cls;
    $('connDot').className = 'dot';
    let txt = p.txt;
    if (s.phase === 'connected' && s.me && s.me.name) txt += ` • ${s.me.name}`;
    $('connText').textContent = txt;

    const needLink = s.phase === 'waiting_qr' || s.phase === 'logged_out';
    $('linkBtn').classList.toggle('active', needLink);
    // লিংক না থাকলে অটো-মোডাল খোলা (একবার)
    if (needLink && !sessionStorage.getItem('bp_autopair') && $('pairModal').hidden) {
      sessionStorage.setItem('bp_autopair', '1');
      openModal('pairModal');
    }
    if (s.phase === 'connected') sessionStorage.removeItem('bp_autopair');
  }

  /* ---------- চ্যাট লিস্ট ---------- */
  function renderChatList() {
    const list = $('chatList');
    const filter = state.filter.trim().toLowerCase();
    const items = [...state.chats]
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))
      .filter(c => !filter || (c.name || '').toLowerCase().includes(filter) || (c.id || '').includes(filter));

    list.innerHTML = items.map(c => {
      const preview = c.lastKind && c.lastKind !== 'text' ? (KIND_ICON[c.lastKind] || '📎') :
        (c.lastText ? esc(c.lastText).slice(0, 60) : '<span style="opacity:.5">কোনো বার্তা নেই</span>');
      return `
      <div class="chat-item ${c.id === state.activeJid ? 'active' : ''}" data-jid="${esc(c.id)}">
        <div class="avatar" style="background:${avColor(c.id)}">${esc(initial(c.name))}</div>
        <div class="ci-body">
          <div class="ci-top">
            <span class="ci-name">${esc(c.name)}</span>
            <span class="ci-time">${listTime(c.ts)}</span>
          </div>
          <div class="ci-bottom">
            <span class="ci-last">${preview}</span>
            ${c.unread ? `<span class="ci-unread">${c.unread > 99 ? '99+' : c.unread}</span>` : ''}
          </div>
        </div>
      </div>`;
    }).join('') || `<div style="padding:30px;text-align:center;color:var(--text-2);font-size:13px;">কোনো চ্যাট পাওয়া যায়নি</div>`;

    list.querySelectorAll('.chat-item').forEach(el => {
      el.onclick = () => openChat(el.dataset.jid);
    });
    updateTitle();
  }

  /* ---------- চ্যাট খোলা ---------- */
  async function openChat(jid) {
    state.activeJid = jid;
    document.querySelector('.wa-shell').classList.add('hide-side');
    $('emptyState').hidden = true;
    $('chatView').hidden = false;

    const chat = state.chats.find(c => c.id === jid);
    const name = chat ? chat.name : jid;
    $('chatName').textContent = name;
    $('chatAvatar').textContent = initial(name);
    $('chatAvatar').style.background = avColor(jid);
    $('chatPresence').textContent = '…';
    chat.unread = 0;
    renderChatList();

    socket.emit('chat-open', { jid });

    // মেসেজ লোড
    let map = state.messages.get(jid);
    if (!map || map.size === 0) {
      try {
        const res = await fetch(`/api/messages/${encodeURIComponent(jid)}`);
        if (res.ok) {
          const msgs = await res.json();
          map = new Map(msgs.map(m => [m.id, m]));
          state.messages.set(jid, map);
        }
      } catch (_) {}
    }
    renderMessages();
  }

  function closeChat() {
    state.activeJid = null;
    document.querySelector('.wa-shell').classList.remove('hide-side');
    $('chatView').hidden = true;
    $('emptyState').hidden = false;
    socket.emit('chat-closed');
    renderChatList();
  }

  /* ---------- মেসেজ রেন্ডার ---------- */
  function ticksHtml(m) {
    if (!m.fromMe) return '';
    let cls = '', glyph = '✓';
    const st = m.status || 0;
    if (st >= 4) { cls = 'read'; glyph = '✓✓'; }
    else if (st === 3) { glyph = '✓✓'; }
    else if (st === 2) { glyph = '✓'; }
    return `<span class="ticks ${cls}">${glyph}</span>`;
  }

  function bubbleHtml(m, chatIsGroup) {
    let inner = '';
    if (m.kind === 'deleted') {
      inner = `<span class="media-placeholder">${KIND_BN.deleted}</span>`;
    } else if (m.kind === 'image' && m.hasMedia) {
      inner = `<img class="media" loading="lazy" src="/api/media/${encodeURIComponent(m.jid)}/${encodeURIComponent(m.id)}" alt="ছবি" onerror="this.outerHTML='<span class=\\'media-placeholder\\'>📷 ছবি (ডাউনলোড করা যায়নি)</span>'">` +
        (m.text ? esc(m.text) : '');
    } else if (m.kind === 'text') {
      inner = esc(m.text);
    } else if (m.kind === 'reaction') {
      inner = `<span class="reaction-emoji">${esc(m.text)}</span>`;
    } else {
      inner = `<span class="media-placeholder">${KIND_BN[m.kind] || '📎 মেসেজ'}</span>` + (m.text ? `<div style="margin-top:3px">${esc(m.text)}</div>` : '');
    }
    const sender = (chatIsGroup && !m.fromMe)
      ? `<span class="sender-tag">${esc(m.senderName || String(m.sender || '').split('@')[0] || '')}</span>` : '';
    return `${sender}${inner}<span class="meta">${fmtTime(m.ts)} ${ticksHtml(m)}</span>`;
  }

  function messageEl(m, chatIsGroup) {
    const row = document.createElement('div');
    row.className = 'msg-row ' + (m.fromMe ? 'out' : 'in');
    row.dataset.id = m.id;
    const b = document.createElement('div');
    b.className = 'bubble';
    b.innerHTML = bubbleHtml(m, chatIsGroup);
    row.appendChild(b);
    return row;
  }

  function renderMessages() {
    const jid = state.activeJid;
    if (!jid) return;
    const map = state.messages.get(jid);
    const box = $('messages');
    box.innerHTML = '';
    const chip = document.createElement('div');
    chip.className = 'notice-chip';
    chip.textContent = '🔒 এই চ্যাটের বার্তাগুলো এন্ড-টু-এন্ড এনক্রিপ্টেড';
    box.appendChild(chip);

    const chatIsGroup = jid.endsWith('@g.us');
    const msgs = map ? [...map.values()].sort((a, b) => a.ts - b.ts) : [];
    let lastDay = '';
    for (const m of msgs) {
      const day = fmtDay(m.ts);
      if (day !== lastDay) {
        const d = document.createElement('div');
        d.className = 'day-chip';
        d.textContent = day;
        box.appendChild(d);
        lastDay = day;
      }
      const el = messageEl(m, chatIsGroup);
      el.querySelector('img.media')?.addEventListener('click', (e) => {
        window.open(e.target.src, '_blank');
      });
      box.appendChild(el);
    }
    box.scrollTop = box.scrollHeight;
  }

  function appendMessage(m, scroll) {
    const jid = state.activeJid;
    if (!jid || m.jid !== jid) return;
    const box = $('messages');
    const existing = box.querySelector(`[data-id="${CSS.escape(m.id)}"]`);
    const chatIsGroup = jid.endsWith('@g.us');
    if (existing) {
      const el = messageEl(m, chatIsGroup);
      el.querySelector('img.media')?.addEventListener('click', (e) => window.open(e.target.src, '_blank'));
      existing.replaceWith(el);
      return;
    }
    const day = fmtDay(m.ts);
    const chips = [...box.querySelectorAll('.day-chip')];
    const lastChip = chips[chips.length - 1];
    if (!lastChip || lastChip.textContent !== day) {
      const d = document.createElement('div');
      d.className = 'day-chip';
      d.textContent = day;
      box.appendChild(d);
    }
    const el = messageEl(m, chatIsGroup);
    el.querySelector('img.media')?.addEventListener('click', (e) => window.open(e.target.src, '_blank'));
    box.appendChild(el);
    if (scroll) box.scrollTop = box.scrollHeight;
  }

  /* ---------- মেসেজ পাঠানো ---------- */
  async function sendText() {
    const input = $('msgInput');
    const text = input.value.trim();
    if (!text || !state.activeJid) return;
    input.value = '';
    autosize();
    try {
      const res = await fetch('/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jid: state.activeJid, text })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'পাঠানো যায়নি');
    } catch (e) {
      toast('⚠️ ' + e.message);
      input.value = text;
      autosize();
    }
  }

  function sendImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const res = await fetch('/api/send-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jid: state.activeJid, image: reader.result, caption: '' })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'পাঠানো যায়নি');
          resolve();
        } catch (e) { reject(e); }
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  /* ---------- ইনপুট ---------- */
  const msgInput = $('msgInput');
  function autosize() {
    msgInput.style.height = 'auto';
    msgInput.style.height = Math.min(msgInput.scrollHeight, 130) + 'px';
  }
  msgInput.addEventListener('input', () => {
    autosize();
    if (!socket || !state.activeJid) return;
    clearTimeout(typingTimer);
    socket.emit('typing', { jid: state.activeJid, on: true });
    typingTimer = setTimeout(() => socket.emit('typing', { jid: state.activeJid, on: false }), 2500);
  });
  msgInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendText();
    }
  });
  $('sendBtn').onclick = sendText;

  $('attachBtn').onclick = () => $('fileInput').click();
  $('fileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    toast('📤 ছবি পাঠানো হচ্ছে…');
    try { await sendImage(file); } catch (err) { toast('⚠️ ' + err.message); }
  });

  /* ---------- ইমোজি পিকার ---------- */
  const EMOJIS = ['😀','😁','😂','🤣','😊','😍','😘','😎','🤩','🥳','😏','😌','😔','😴','🤠','😭','😡','👍','👎','👏','🙏','💪','🤝','👌','✌️','🤞','❤️','🧡','💚','💙','💜','🔥','✨','🎉','🌟','💯','⚡','🌈','👑','🎯','📌','📞','📱','💬','📸','🎵','☕','🍕','🌙','☀️','✅','❌','❓','❗','🤔','😢','😅','🙂','🥰','🤗','😇','🫡','😎','😴'];
  const pop = $('emojiPop');
  pop.innerHTML = EMOJIS.map(e => `<button type="button">${e}</button>`).join('');
  pop.querySelectorAll('button').forEach(b => b.onclick = () => {
    msgInput.value += b.textContent;
    msgInput.focus();
    autosize();
  });
  $('emojiBtn').onclick = (e) => { e.stopPropagation(); pop.hidden = !pop.hidden; };
  document.addEventListener('click', (e) => {
    if (!pop.hidden && !pop.contains(e.target) && e.target !== $('emojiBtn')) pop.hidden = true;
  });

  /* ---------- মোডাল ---------- */
  function openModal(id) { $(id).hidden = false; }
  function closeModal(id) { $(id).hidden = true; }
  $('pairClose').onclick = () => closeModal('pairModal');
  $('adminClose').onclick = () => closeModal('adminModal');
  $('pairModal').addEventListener('click', (e) => { if (e.target.id === 'pairModal') closeModal('pairModal'); });
  $('adminModal').addEventListener('click', (e) => { if (e.target.id === 'adminModal') closeModal('adminModal'); });

  document.querySelectorAll('.tab').forEach(t => t.onclick = () => {
    document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
    t.classList.add('active');
    $('tab-qr').hidden = t.dataset.tab !== 'qr';
    $('tab-code').hidden = t.dataset.tab !== 'code';
  });

  $('linkBtn').onclick = () => openModal('pairModal');
  $('adminBtn').onclick = () => { refreshAdmin(); openModal('adminModal'); };
  $('logoutBtn').onclick = async () => {
    await fetch('/api/logout', { method: 'POST' });
    location.replace('/');
  };

  /* ---------- পেয়ার মোডাল ---------- */
  function renderPairModal() {
    const s = state.status || {};
    const img = $('qrImg');
    const frame = $('qrFrame');
    if (s.qr) {
      img.src = s.qr;
      img.style.display = 'block';
      $('qrWait').textContent = '';
      $('qrWait').style.display = 'none';
      frame.classList.add('has-qr');
    } else {
      img.style.display = 'none';
      frame.classList.remove('has-qr');
      const w = $('qrWait');
      w.style.display = 'flex';
      w.textContent = s.phase === 'connected' ? '✅ কানেক্টেড — QR লাগবে না' : 'QR তৈরি হচ্ছে…';
    }
    if (s.pairingCode) {
      $('codeDisplay').hidden = false;
      $('bigCode').textContent = s.pairingCode;
    }
    const st = $('pairStatus');
    if (s.networkBlocked) {
      st.innerHTML = '⚠️ <b>এই সার্ভার থেকে WhatsApp-এর সার্ভারে পৌঁছানো যাচ্ছে না</b> (নেটওয়ার্ক ফায়ারওয়াল/ব্লক)।<br>অ্যাপটি নিজের কম্পিউটারে <code>npm start</code> দিয়ে চালালে ঠিকঠাক কাজ করবে।';
    } else if (s.phase === 'connected') st.textContent = `✅ লিংকড: ${s.me ? (s.me.name || s.me.number) : ''}`;
    else if (s.phase === 'waiting_qr') st.textContent = 'QR স্ক্যান বা পেয়ারিং কোড ব্যবহার করুন';
    else if (s.phase === 'logged_out') st.textContent = 'কোনো অ্যাকাউন্ট লিংক নেই — এখন লিংক করুন';
    else st.textContent = 'সংযোগ চলছে…';
  }

  $('genCodeBtn').onclick = async () => {
    const phone = $('phoneInput').value.trim();
    if (phone.replace(/\D/g, '').length < 8) return toast('সঠিক নম্বর দিন (যেমন: 8801XXXXXXXXX)');
    $('genCodeBtn').disabled = true;
    try {
      const res = await fetch('/api/pair-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      $('codeDisplay').hidden = false;
      $('bigCode').textContent = data.code;
      toast('✅ কোড এসেছে — ফোনে টাইপ করুন');
    } catch (e) {
      toast('⚠️ ' + e.message);
    } finally {
      $('genCodeBtn').disabled = false;
    }
  };

  $('copyCodeBtn').onclick = () => {
    const code = $('bigCode').textContent.trim();
    navigator.clipboard?.writeText(code).then(() => toast('📋 কপি হয়েছে: ' + code)).catch(() => {});
  };

  /* ---------- অ্যাডমিন প্যানেল ---------- */
  async function refreshAdmin() {
    try {
      const res = await fetch('/api/status');
      if (!res.ok) return;
      const s = await res.json();
      state.status = s;
      updateAdminPanel();
      renderStatus();
    } catch (_) {}
  }

  function updateAdminPanel() {
    const s = state.status;
    if (!s || $('adminModal').hidden) return;
    $('adName').textContent = s.me ? (s.me.name || '+' + s.me.number) : '—';
    $('adNumber').textContent = s.me ? '+' + s.me.number : '—';
    $('adStatus').textContent = (PHASES[s.phase] || PHASES.connecting).txt;
    $('adChats').textContent = s.chats ?? '—';
    $('adMsgs').textContent = s.messages ?? '—';
  }

  $('adRestart').onclick = async () => {
    toast('🔄 রিস্টার্ট হচ্ছে…');
    await fetch('/api/wa-restart', { method: 'POST' });
    setTimeout(refreshAdmin, 1500);
  };
  $('adWaLogout').onclick = async () => {
    if (!confirm('WhatsApp থেকে লগআউট করবেন? আবার ব্যবহার করতে নতুন QR/কোড দিয়ে লিংক করতে হবে।')) return;
    toast('⚠️ লগআউট হচ্ছে…');
    await fetch('/api/wa-logout', { method: 'POST' });
    setTimeout(refreshAdmin, 2000);
  };

  /* ---------- সার্চ ---------- */
  $('searchInput').addEventListener('input', (e) => {
    state.filter = e.target.value;
    renderChatList();
  });

  /* ---------- RGB টগল ---------- */
  const rgbBtn = $('rgbBtn');
  const rgbSaved = localStorage.getItem('bp_rgb');
  if (rgbSaved === null || rgbSaved === '1') document.body.classList.add('rgb-on');
  rgbBtn.onclick = () => {
    const on = document.body.classList.toggle('rgb-on');
    localStorage.setItem('bp_rgb', on ? '1' : '0');
    rgbBtn.classList.toggle('active', on);
    toast(on ? '💡 RGB লাইটিং চালু' : '💡 RGB লাইটিং বন্ধ');
  };
  rgbBtn.classList.toggle('active', document.body.classList.contains('rgb-on'));

  /* ---------- ব্যাক বাটন ---------- */
  $('backBtn').onclick = closeChat;

  /* ---------- নোটিফিকেশন বিপ ---------- */
  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.frequency.value = 880;
      g.gain.setValueAtTime(.0001, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(.06, ctx.currentTime + .02);
      g.gain.exponentialRampToValueAtTime(.0001, ctx.currentTime + .25);
      o.start(); o.stop(ctx.currentTime + .3);
    } catch (_) {}
  }

  /* ---------- শুরু ---------- */
  (async function init() {
    // লগইন চেক
    try {
      const res = await fetch('/api/me');
      if (!res.ok) return location.replace('/');
    } catch (_) { return location.replace('/'); }

    connectSocket();
    // প্রাথমিক ডেটা
    try {
      const [chatsRes, statusRes] = await Promise.all([
        fetch('/api/chats'), fetch('/api/status')
      ]);
      if (chatsRes.ok) { state.chats = await chatsRes.json(); renderChatList(); }
      if (statusRes.ok) { state.status = await statusRes.json(); renderStatus(); renderPairModal(); }
    } catch (_) {}
    updateTitle();

    // পুরনো সেশনের মেসেজ ক্যাশ করা (প্রথম ৫০ চ্যাটের শেষ মেসেজগুলো লোড)
    // হালকা রাখার জন্য শুধু চ্যাট ওপেন করলে লোড হয়
  })();
})();
