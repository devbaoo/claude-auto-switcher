// Claude Accounts Sidecar UI — Modern, lightweight Antigravity view.
// @ts-check
(function () {
  // @ts-ignore provided by ui.html bridge
  const host = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));

  /** @type {any} */
  let state = host.getState() || null;
  /** @type {HTMLElement | null} */
  let openMenu = null;
  /** @type {HTMLElement | null} */
  let openMenuTrigger = null;
  /** @type {{ id: string, value: string, fresh?: boolean } | null} */
  let editing = null;
  /** @type {{ id: string, to: number } | null} */
  let drag = null;

  const S = (body, box = '0 0 16 16') =>
    `<svg viewBox="${box}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const dot = (x, y, r = 1.1) => `<circle cx="${x}" cy="${y}" r="${r}" fill="currentColor" stroke="none"/>`;

  const ICONS = {
    plus: S('<path d="M8 3.2v9.6M3.2 8h9.6"/>'),
    more: S(dot(3.5, 8) + dot(8, 8) + dot(12.5, 8)),
    grip: S(dot(3, 3.5) + dot(7, 3.5) + dot(3, 7) + dot(7, 7) + dot(3, 10.5) + dot(7, 10.5), '0 0 10 14'),
    refresh: S('<path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3"/>'),
    loader:
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">' +
      '<circle class="loader-track" cx="8" cy="8" r="5.5"/><circle class="loader-arc" cx="8" cy="8" r="5.5" pathLength="100"/></svg>',
    check: S('<path d="M3.5 8.5 6.5 11.5 12.5 4.5"/>'),
    edit: S('<path d="M10.5 2.5l3 3L6 13H3v-3z"/>'),
    key: S('<circle cx="5.5" cy="10.5" r="2.5"/><path d="M7.3 8.7 13 3m-2 2 1.5 1.5"/>'),
    ban: S('<circle cx="8" cy="8" r="5.5"/><path d="M4.1 11.9l7.8-7.8"/>'),
    reset: S('<path d="M3 8a5 5 0 1 0 1.5-3.5M3 2.5v3h3"/>'),
    up: S('<path d="M8 13V3M4 7l4-4 4 4"/>'),
    down: S('<path d="M8 3v10M4 9l4 4 4-4"/>'),
    trash: S('<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5"/>'),
    external: S('<path d="M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5"/>'),
    copy: S('<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5"/><path d="M10.5 5.5V3.5a.5.5 0 0 0-.5-.5H3.5a.5.5 0 0 0-.5.5V10a.5.5 0 0 0 .5.5h2"/>'),
    link: S('<path d="M6.5 9.5l3-3M7.5 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M8.5 11.5l-1 1A2.5 2.5 0 0 1 4 9l1-1"/>'),
    remote: S('<path d="M2.5 3 6.5 7 2.5 11M13.5 5 9.5 9 13.5 13"/>'),
    play: S('<path d="M5 3.5 12.5 8 5 12.5z"/>'),
    stop: S('<rect x="4" y="4" width="8" height="8" rx="1.5"/>'),
  };

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function icon(name) {
    return el('span', { class: 'icon' + (name === 'loader' ? ' icon-loader' : ''), 'aria-hidden': 'true', html: ICONS[name] });
  }

  function cmd(command, id) {
    host.postMessage({ type: 'command', command, ...(id ? { id } : {}) });
  }

  function fmtDuration(ms) {
    if (ms <= 0) return 'now';
    const mins = Math.ceil(ms / 60000);
    if (mins < 60) return `${mins}m`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h < 24) return m ? `${h}h ${m}m` : `${h}h`;
    const d = Math.floor(h / 24);
    const rh = h % 24;
    return rh ? `${d}d ${rh}h` : `${d}d`;
  }

  function fmtPlan(p) {
    if (!p) return '';
    return p.replace(/^claude_/i, '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function meterTone(pct) {
    return pct >= 90 ? 'high' : '';
  }

  function closeMenu() {
    if (openMenu) {
      openMenu.remove();
      openMenu = null;
      openMenuTrigger = null;
    }
  }

  function showMenu(anchor, items) {
    if (openMenu && openMenuTrigger === anchor) {
      closeMenu();
      return;
    }
    closeMenu();
    const menuEl = el('div', { class: 'cas-menu', role: 'menu' });
    for (const item of items) {
      if (item === 'sep') {
        menuEl.append(el('div', { class: 'cas-menu-sep' }));
        continue;
      }
      menuEl.append(
        el(
          'button',
          {
            type: 'button',
            class: 'cas-menu-item' + (item.danger ? ' danger' : ''),
            role: 'menuitem',
            onClick: () => {
              closeMenu();
              item.onClick();
            },
          },
          item.icon ? icon(item.icon) : null,
          el('span', { text: item.label }),
        ),
      );
    }
    document.body.append(menuEl);
    const rect = anchor.getBoundingClientRect();
    const mw = menuEl.offsetWidth;
    const mh = menuEl.offsetHeight;
    let left = Math.min(rect.right - mw, window.innerWidth - mw - 8);
    if (left < 8) left = 8;
    let top = rect.bottom + 4;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 4);
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
    openMenu = menuEl;
    openMenuTrigger = anchor;
  }

  document.addEventListener('click', (e) => {
    if (openMenu && !openMenu.contains(/** @type {Node} */ (e.target)) && e.target !== openMenuTrigger && !openMenuTrigger?.contains(/** @type {Node} */ (e.target))) {
      closeMenu();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openMenu) closeMenu();
  });

  function openAddMenu(anchor) {
    showMenu(anchor, [
      { label: 'Sign in with Claude login (auto Gmail)', icon: 'remote', onClick: () => cmd('usageSignIn') },
      { label: 'Sign in with browser (token)', icon: 'external', onClick: () => cmd('addBrowser') },
      { label: 'Copy sign-in link', icon: 'copy', onClick: () => cmd('addLink') },
      { label: 'Paste OAuth token', icon: 'key', onClick: () => cmd('addPaste') },
      'sep',
      { label: 'Import token in use', icon: 'link', onClick: () => cmd('importCurrent') },
    ]);
  }

  function renderHero() {
    const accounts = state.accounts || [];
    const cur = accounts.find((a) => a.current);
    const using = state.using || 'other';
    const now = Date.now();

    let title = 'No account selected';
    let sub = 'Add or select an account below';
    let dotClass = 'muted';
    let plan = '';
    let windows = [];
    let remoteReady = false;
    let showRemotePill = false;

    if (state.switching) {
      const target = accounts.find((a) => a.id === state.switching);
      title = target ? `Switching to ${target.label}…` : 'Switching account…';
      sub = 'Updating credentials';
      dotClass = 'pulse';
    } else if (using === 'account' && cur) {
      title = cur.label;
      plan = fmtPlan(cur.plan);
      windows = cur.usage?.windows || [];
      remoteReady = Boolean(cur.login || cur.usageLoginRemote);
      showRemotePill = true;
      if (cur.health === 'limited' && cur.limitedUntil) {
        dotClass = 'warn';
        sub = `${cur.limitLabel || 'Usage limit'} · resets in ${fmtDuration(cur.limitedUntil - now)}`;
      } else if (cur.health === 'rejected') {
        dotClass = 'err';
        sub = cur.authError || 'Token rejected — update token';
      } else if (cur.health === 'disabled') {
        dotClass = 'muted';
        sub = 'Disabled';
      } else {
        dotClass = 'ok';
        sub = cur.usageEmail && cur.usageEmail !== cur.label ? `${cur.usageEmail} · ${cur.tokenHint}` : cur.tokenHint || 'Active in new sessions';
      }
    } else if (using === 'login') {
      title = state.loginName || state.loginEmail || 'Claude Code /login';
      plan = fmtPlan(state.loginPlan);
      dotClass = state.loginLimit ? 'warn' : state.loginSignedOut ? 'muted' : 'ok';
      sub = state.loginLimit
        ? `${state.loginLimit.label} · resets in ${fmtDuration(state.loginLimit.until - now)}`
        : state.loginSignedOut
          ? 'Signed out in Claude Code'
          : state.loginEmail || 'Using Claude Code /login';
      const linked = accounts.find((a) => a.login);
      if (linked?.usage?.windows) windows = linked.usage.windows;
      remoteReady = !state.loginSignedOut;
      showRemotePill = true;
    } else {
      title = 'External token';
      sub = 'CLAUDE_CODE_OAUTH_TOKEN not in your saved list';
      dotClass = 'muted';
    }

    const metersEl = windows.length
      ? el(
          'div',
          { class: 'meters' },
          windows.map((w) => {
            const pct = Math.max(0, Math.min(100, Math.round(w.percent)));
            const tone = meterTone(pct);
            const resetTxt = w.resetsAt && w.resetsAt > now ? `resets in ${fmtDuration(w.resetsAt - now)}` : '';
            return el(
              'div',
              { class: 'meter' },
              el(
                'div',
                { class: 'meter-head' },
                el('span', { class: 'meter-label', text: w.label }),
                el(
                  'span',
                  { class: 'meter-val' },
                  resetTxt ? el('span', { class: 'meter-reset', text: resetTxt }) : null,
                  el('span', { class: 'meter-pct ' + tone, text: `${pct}%` }),
                ),
              ),
              el('div', { class: 'meter-track' }, el('div', { class: 'meter-fill ' + tone, style: `width:${pct}%` })),
            );
          }),
        )
      : null;

    return el(
      'section',
      { class: 'cas-surface hero' },
      el(
        'div',
        { class: 'hero-top' },
        el(
          'div',
          { class: 'hero-id' },
          el('div', { class: 'hero-kicker' }, el('span', { class: 'status-dot ' + dotClass }), 'Active Account'),
          el(
            'div',
            { class: 'hero-name-row' },
            el('div', { class: 'hero-name', text: title }),
            plan ? el('span', { class: 'pill subtle', text: plan }) : null,
          ),
          el('div', { class: 'hero-sub', text: sub }),
        ),
        showRemotePill
          ? el(
              'button',
              {
                type: 'button',
                class: 'pill ' + (remoteReady ? 'subtle' : ''),
                title: remoteReady
                  ? 'Claude Code /remote-control (claude.ai/code) is ready. Independent of Antigravity Remote Control.'
                  : 'Click to use Claude Code /login for claude.ai/code Remote Control (does not affect Antigravity Remote Control).',
                onClick: () => cmd('useLogin'),
              },
              remoteReady ? 'Claude Remote' : 'Token only',
            )
          : null,
      ),
      metersEl,
    );
  }

  function renderContinuingBanner() {
    const c = state.continuing;
    if (!c) return null;
    const shortId = c.sessionId.length > 14 ? c.sessionId.slice(0, 8) + '…' : c.sessionId;
    return el(
      'section',
      { class: 'banner', role: 'status' },
      el(
        'div',
        { class: 'banner-row' },
        el(
          'div',
          { class: 'banner-title' },
          icon('loader'),
          el('span', { text: `Continuing on ${c.accountLabel}` }),
        ),
        el('button', { type: 'button', class: 'btn xs danger', onClick: () => cmd('stopContinue') }, icon('stop'), 'Stop'),
      ),
      el('div', { class: 'banner-sub mono', text: `Session ${shortId}${c.cwd ? ' · ' + c.cwd : ''}` }),
    );
  }

  function renderSignInBanner() {
    const si = state.signIn;
    if (!si) return null;
    return el(
      'section',
      { class: 'banner' },
      el(
        'div',
        { class: 'banner-row' },
        el('div', { class: 'banner-title' }, icon('loader'), el('span', { text: si.title })),
        el('button', { type: 'button', class: 'btn xs ghost', onClick: () => host.postMessage({ type: 'signIn', action: 'cancel' }) }, 'Cancel'),
      ),
      el('div', { class: 'banner-sub', text: si.stage === 'starting' ? 'Preparing sign-in link…' : si.hint || 'Finish signing in on your browser.' }),
      si.url
        ? el(
            'div',
            { class: 'banner-actions' },
            el('button', { type: 'button', class: 'btn xs primary', onClick: () => host.postMessage({ type: 'signIn', action: 'open' }) }, icon('external'), 'Open browser'),
            el('button', { type: 'button', class: 'btn xs secondary', onClick: () => host.postMessage({ type: 'signIn', action: 'copy' }) }, icon('copy'), 'Copy link'),
          )
        : null,
    );
  }

  function renderAutomationStrip() {
    const autoSwitch = Boolean(state.autoSwitch);
    const autoContinue = state.afterSwitch === 'continue';
    const curModel = (state.defaultModel || '').toLowerCase();
    const models = [
      { id: '', label: 'Auto' },
      { id: 'opus', label: 'Opus' },
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'haiku', label: 'Haiku' },
    ];
    return el(
      'section',
      { class: 'cas-surface auto-strip' },
      el(
        'div',
        { class: 'toggle-row' },
        el(
          'div',
          { class: 'toggle-copy' },
          el('span', { class: 'toggle-title', text: 'Default model' }),
          el('span', { class: 'toggle-hint', text: 'Applied to Claude CLI & MCP runs' }),
        ),
        el(
          'div',
          { class: 'model-seg', role: 'group', 'aria-label': 'Default Claude model' },
          models.map((m) =>
            el(
              'button',
              {
                type: 'button',
                class: curModel === m.id ? 'active' : '',
                'aria-pressed': String(curModel === m.id),
                onClick: () => host.postMessage({ type: 'setConfig', updates: { defaultModel: m.id } }),
              },
              m.label,
            ),
          ),
        ),
      ),
      el(
        'div',
        { class: 'toggle-row' },
        el(
          'div',
          { class: 'toggle-copy' },
          el('span', { class: 'toggle-title', text: 'Auto-switch' }),
          el('span', { class: 'toggle-hint', text: 'Switch account automatically on limit or error' }),
        ),
        el('button', {
          type: 'button',
          class: 'switch',
          role: 'switch',
          'aria-label': 'Auto-switch',
          'aria-checked': String(autoSwitch),
          onClick: () => cmd(autoSwitch ? 'autoSwitchOff' : 'autoSwitchOn'),
        }),
      ),
      el(
        'div',
        { class: 'toggle-row' },
        el(
          'div',
          { class: 'toggle-copy' },
          el('span', { class: 'toggle-title', text: 'Auto-continue after switch' }),
          el('span', { class: 'toggle-hint', text: 'Resume paused Claude session on the new account' }),
        ),
        el('button', {
          type: 'button',
          class: 'switch',
          role: 'switch',
          'aria-label': 'Auto-continue after switch',
          'aria-checked': String(autoContinue),
          onClick: () => cmd(autoContinue ? 'autoContinueOff' : 'autoContinueOn'),
        }),
      ),
    );
  }

  function commitRename(id, value) {
    const trimmed = value.trim();
    editing = null;
    if (trimmed) host.postMessage({ type: 'rename', id, label: trimmed });
    host.postMessage({ type: 'renameEnd', id });
    render();
  }

  function renderAccountCard(a, index, total) {
    const now = Date.now();
    const isEditing = editing && editing.id === a.id;
    const isCurrent = Boolean(a.current && state.using === 'account');

    let meta = a.usageEmail && a.usageEmail !== a.label ? `${a.usageEmail} · ${a.tokenHint}` : a.tokenHint || (a.usageLogin ? 'Saved login' : 'Needs sign-in');
    let metaTone = '';
    if (a.health === 'limited' && a.limitedUntil) {
      meta = `${a.limitLabel || 'Limited'} · resets in ${fmtDuration(a.limitedUntil - now)}`;
      metaTone = 'strong';
    } else if (a.health === 'rejected') {
      meta = a.authError || 'Token rejected';
      metaTone = 'strong';
    } else if (a.health === 'disabled') {
      meta = 'Disabled';
    }

    const windows = a.usage?.windows || [];
    const cardEl = el('div', {
      class: 'acct-card' + (isCurrent ? ' current' : '') + (!a.enabled ? ' disabled' : ''),
      draggable: !isEditing,
      tabindex: '0',
      'data-id': a.id,
      onDblclick: (e) => {
        if (isEditing || e.target.closest('button, input')) return;
        if (!isCurrent) cmd('use', a.id);
      },
      onKeydown: (e) => {
        if (isEditing) return;
        if (e.key === 'Enter' && !isCurrent) {
          e.preventDefault();
          cmd('use', a.id);
        } else if (e.key === 'F2') {
          e.preventDefault();
          editing = { id: a.id, value: a.label };
          render();
        } else if (e.altKey && e.key === 'ArrowUp' && index > 0) {
          e.preventDefault();
          cmd('moveUp', a.id);
        } else if (e.altKey && e.key === 'ArrowDown' && index < total - 1) {
          e.preventDefault();
          cmd('moveDown', a.id);
        }
      },
      onDragstart: (e) => {
        drag = { id: a.id, to: index };
        cardEl.classList.add('dragging');
        e.dataTransfer?.setData('text/plain', a.id);
      },
      onDragend: () => {
        cardEl.classList.remove('dragging');
        document.querySelectorAll('.drop-before, .drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
        drag = null;
      },
      onDragover: (e) => {
        if (!drag || drag.id === a.id) return;
        e.preventDefault();
        const rect = cardEl.getBoundingClientRect();
        const before = e.clientY < rect.top + rect.height / 2;
        cardEl.classList.toggle('drop-before', before);
        cardEl.classList.toggle('drop-after', !before);
        drag.to = before ? index : index + 1;
      },
      onDragleave: () => {
        cardEl.classList.remove('drop-before', 'drop-after');
      },
      onDrop: (e) => {
        e.preventDefault();
        cardEl.classList.remove('drop-before', 'drop-after');
        if (!drag || drag.id === a.id) return;
        const fromIdx = (state.accounts || []).findIndex((x) => x.id === drag.id);
        let to = drag.to;
        if (fromIdx >= 0 && fromIdx < to) to -= 1;
        host.postMessage({ type: 'move', id: drag.id, to });
        drag = null;
      },
    });

    const titleNode = isEditing
      ? (() => {
          const inp = /** @type {HTMLInputElement} */ (
            el('input', {
              class: 'acct-rename',
              type: 'text',
              placeholder: 'name@gmail.com',
              value: editing.value,
              onInput: (e) => {
                if (editing) editing.value = e.target.value;
              },
              onKeydown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitRename(a.id, inp.value);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  editing = null;
                  host.postMessage({ type: 'renameEnd', id: a.id });
                  render();
                }
              },
              onBlur: () => {
                if (editing && editing.id === a.id) commitRename(a.id, inp.value);
              },
            })
          );
          queueMicrotask(() => {
            inp.focus();
            inp.select();
          });
          return inp;
        })()
      : el(
          'div',
          { class: 'acct-title-row' },
          el('span', { class: 'acct-name', text: a.label }),
          isCurrent ? el('span', { class: 'pill solid', text: 'In use' }) : null,
          a.usageLoginRemote || a.login ? el('span', { class: 'pill', text: '/login', title: 'Linked to Claude Code /login' }) : null,
          a.checking ? icon('loader') : null,
        );

    const moreBtn = el(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        title: 'More actions',
        'aria-label': `More actions for ${a.label}`,
        onClick: (e) => {
          e.stopPropagation();
          const items = [];
          if (!isCurrent) items.push({ label: 'Use account', icon: 'check', onClick: () => cmd('use', a.id) });
          items.push({ label: 'Refresh usage', icon: 'refresh', onClick: () => cmd('refreshUsage', a.id) });
          items.push({
            label: 'Rename',
            icon: 'edit',
            onClick: () => {
              editing = { id: a.id, value: a.label };
              render();
            },
          });
          items.push({ label: 'Update token', icon: 'key', onClick: () => cmd('updateToken', a.id) });
          items.push('sep');
          if (a.usageLogin) {
            if (!a.usageLoginRemote) items.push({ label: 'Enable Remote Control login', icon: 'remote', onClick: () => cmd('loginForRemote', a.id) });
            items.push({ label: 'Remove saved login', icon: 'ban', onClick: () => cmd('usageSignOut', a.id) });
          } else {
            items.push({ label: 'Sign in to get Gmail (/login)', icon: 'remote', onClick: () => cmd('usageSignIn', a.id) });
          }
          items.push({ label: a.login ? 'Unlink from /login' : 'Link to /login', icon: 'link', onClick: () => cmd('toggleLogin', a.id) });
          items.push('sep');
          if (a.health === 'limited' || a.health === 'rejected') {
            items.push({ label: 'Clear limit / error', icon: 'reset', onClick: () => cmd('clearStatus', a.id) });
          }
          items.push({ label: a.enabled ? 'Disable' : 'Enable', icon: 'ban', onClick: () => cmd(a.enabled ? 'disable' : 'enable', a.id) });
          if (index > 0) items.push({ label: 'Move up', icon: 'up', onClick: () => cmd('moveUp', a.id) });
          if (index < total - 1) items.push({ label: 'Move down', icon: 'down', onClick: () => cmd('moveDown', a.id) });
          items.push('sep');
          items.push({ label: 'Remove account', icon: 'trash', danger: true, onClick: () => cmd('remove', a.id) });
          showMenu(moreBtn, items);
        },
      },
      icon('more'),
    );

    cardEl.append(
      el(
        'div',
        { class: 'acct-top' },
        el('span', { class: 'drag-handle', title: 'Drag to reorder' }, icon('grip')),
        el('span', { class: 'acct-rank', text: `#${index + 1}` }),
        el('div', { class: 'acct-main' }, titleNode, el('div', { class: 'acct-meta ' + metaTone, text: meta })),
        el(
          'div',
          { class: 'acct-actions' },
          !isCurrent
            ? el('button', { type: 'button', class: 'btn xs secondary', onClick: () => cmd('use', a.id) }, 'Use')
            : null,
          moreBtn,
        ),
      ),
      windows.length
        ? el(
            'div',
            { class: 'acct-meters' },
            windows.map((w) => {
              const pct = Math.max(0, Math.min(100, Math.round(w.percent)));
              const tone = meterTone(pct);
              return el(
                'div',
                { class: 'mini-meter' },
                el('div', { class: 'mini-meter-head' }, el('span', { text: w.label }), el('strong', { class: tone, text: `${pct}%` })),
                el('div', { class: 'mini-track' }, el('div', { class: 'meter-fill ' + tone, style: `width:${pct}%` })),
              );
            }),
          )
        : null,
    );
    return cardEl;
  }

  function renderAccounts() {
    const accounts = state.accounts || [];
    const addBtn = el(
      'button',
      {
        type: 'button',
        class: 'btn xs primary',
        onClick: () => openAddMenu(addBtn),
      },
      icon('plus'),
      'Add',
    );

    if (!accounts.length) {
      return el(
        'section',
        { class: 'cas-surface empty' },
        el('img', { class: 'empty-logo', src: '/media/logo.svg', alt: '' }),
        el('div', { class: 'empty-title', text: 'No Claude accounts yet' }),
        el('div', { class: 'empty-desc', text: 'Add two or more accounts to switch automatically and keep working when quota runs out.' }),
        el(
          'div',
          { class: 'empty-actions' },
          el('button', { type: 'button', class: 'btn primary', onClick: () => cmd('usageSignIn') }, icon('external'), 'Sign in with Claude (auto Gmail)'),
          el('button', { type: 'button', class: 'btn secondary', onClick: () => cmd('addPaste') }, icon('key'), 'Paste token'),
        ),
      );
    }

    return el(
      'section',
      { style: 'display:flex;flex-direction:column;gap:8px;' },
      el('div', { class: 'section-head' }, el('span', { class: 'section-title', text: `Accounts (${accounts.length})` }), addBtn),
      el(
        'div',
        { class: 'account-list' },
        accounts.map((a, i) => renderAccountCard(a, i, accounts.length)),
      ),
    );
  }

  function renderFooter() {
    return el(
      'footer',
      { class: 'cas-footer' },
      el(
        'div',
        { class: 'cas-footer-links' },
        el('button', { type: 'button', class: 'text-link', onClick: () => cmd('settings') }, 'Settings'),
        el('button', { type: 'button', class: 'text-link', onClick: () => cmd('showLog') }, 'Log'),
        el('button', { type: 'button', class: 'text-link', onClick: () => cmd('continuePaused') }, 'Continue paused'),
      ),
      el('span', { class: 'mono', text: state.version ? `v${state.version}` : '' }),
    );
  }

  function render() {
    if (!state) return;
    closeMenu();
    const sections = [
      renderHero(),
      renderContinuingBanner(),
      renderSignInBanner(),
      renderAutomationStrip(),
      renderAccounts(),
      renderFooter(),
    ].filter(Boolean);
    app.replaceChildren(...sections);
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'state' && msg.state) {
      state = msg.state;
      host.setState(state);
      render();
    } else if (msg.type === 'startRename' && typeof msg.id === 'string') {
      const a = state?.accounts?.find((x) => x.id === msg.id);
      if (a) {
        editing = { id: a.id, value: msg.suggested || (msg.fresh ? '' : a.label), fresh: Boolean(msg.fresh) };
        render();
      }
    }
  });

  // Keep countdown timers fresh every 30s without requiring a backend poll
  setInterval(() => {
    if (state && !editing && !openMenu) render();
  }, 30_000);

  if (state) render();
  host.postMessage({ type: 'ready' });
})();
