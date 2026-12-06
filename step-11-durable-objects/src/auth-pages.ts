/**
 * Self-contained HTML pages for Better Auth's OAuth 2.1 login, multi-company consent picker,
 * and verified-email invitation acceptance.
 */

export function renderLoginPage(search: string): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Sign In — Stockroom Multi-Tenant MCP</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; padding: 1rem; }
    .card { width: 100%; max-width: 400px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 2rem; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.25rem; font-size: 1.35rem; }
    p.sub { margin: 0 0 1.5rem; color: #94a3b8; font-size: 0.9rem; }
    .tabs { display: flex; gap: 0.5rem; margin-bottom: 1.25rem; }
    .tab { flex: 1; padding: 0.5rem; border: 1px solid #334155; background: transparent; color: #94a3b8; border-radius: 8px; cursor: pointer; font-weight: 600; }
    .tab.active { background: #3b82f6; color: white; border-color: #3b82f6; }
    label { display: block; font-size: 0.85rem; margin-bottom: 0.35rem; color: #cbd5e1; }
    input { width: 100%; box-sizing: border-box; padding: 0.65rem 0.75rem; margin-bottom: 1rem; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
    button.submit { width: 100%; padding: 0.75rem; border: none; border-radius: 8px; background: #3b82f6; color: white; font-size: 0.95rem; font-weight: 600; cursor: pointer; }
    button.submit:hover { background: #2563eb; }
    .error { background: rgba(239,68,68,0.15); border: 1px solid #ef4444; color: #fca5a5; padding: 0.65rem; border-radius: 8px; font-size: 0.85rem; margin-bottom: 1rem; display: none; }
    .hidden { display: none; }
    .divider { display: flex; align-items: center; gap: 0.75rem; margin: 1.25rem 0; color: #64748b; font-size: 0.8rem; }
    .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: #334155; }
    button.sso { width: 100%; padding: 0.7rem; border: 1px solid #475569; border-radius: 8px; background: transparent; color: #e2e8f0; font-size: 0.92rem; font-weight: 600; cursor: pointer; }
    button.sso:hover { border-color: #94a3b8; background: rgba(148,163,184,0.08); }
  </style>
</head>
<body>
  <div class="card">
    <h1>Stockroom Multi-Tenant MCP</h1>
    <p class="sub">Sign in to connect your company workspace to Claude or ChatGPT.</p>

    <div class="tabs">
      <button type="button" class="tab active" id="tab-signin" onclick="switchMode('signin')">Sign In</button>
      <button type="button" class="tab" id="tab-signup" onclick="switchMode('signup')">Create Account</button>
    </div>

    <div id="error" class="error"></div>

    <form id="auth-form">
      <div id="name-group" class="hidden">
        <label for="name">Full Name</label>
        <input id="name" type="text" placeholder="Uneeza Ismail" autocomplete="name" />
      </div>
      <label for="email">Email</label>
      <input id="email" type="email" required placeholder="you@company.com" autocomplete="email" />
      <label for="password">Password</label>
      <input id="password" type="password" required minlength="8" placeholder="At least 8 characters" autocomplete="current-password" />
      <button type="submit" class="submit" id="submit-btn">Sign In</button>
    </form>

    <div class="divider">or</div>

    <form id="sso-form">
      <label for="sso-domain">Company SSO Domain (OIDC / SAML)</label>
      <input id="sso-domain" type="text" placeholder="acme.com" autocomplete="organization" />
      <button type="submit" class="sso" id="sso-btn">Sign in with Company SSO</button>
    </form>
  </div>

  <script>
    let mode = 'signin';
    const oauthSearch = ${JSON.stringify(search)};
    const oauthQuery = oauthSearch.startsWith('?') ? oauthSearch.slice(1) : oauthSearch;
    const nameInput = document.getElementById('name');
    const submitBtn = document.getElementById('submit-btn');

    function switchMode(next) {
      mode = next;
      const isSignup = mode === 'signup';
      document.getElementById('tab-signin').classList.toggle('active', !isSignup);
      document.getElementById('tab-signup').classList.toggle('active', isSignup);
      document.getElementById('name-group').classList.toggle('hidden', !isSignup);
      nameInput.required = isSignup;
      submitBtn.textContent = isSignup ? 'Create Account & Continue' : 'Sign In';
      document.getElementById('error').style.display = 'none';
    }

    document.getElementById('auth-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errBox = document.getElementById('error');
      errBox.style.display = 'none';

      const email = document.getElementById('email').value.trim();
      const password = document.getElementById('password').value;
      const name = nameInput.value.trim() || email.split('@')[0];

      const endpoint = mode === 'signin' ? '/api/auth/sign-in/email' : '/api/auth/sign-up/email';
      const body = mode === 'signin'
        ? { email, password, oauth_query: oauthQuery || undefined }
        : { name, email, password, oauth_query: oauthQuery || undefined };

      submitBtn.disabled = true;
      submitBtn.textContent = mode === 'signin' ? 'Signing in...' : 'Creating account...';

      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          credentials: 'include'
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          errBox.textContent = data.message || data.error || 'Authentication failed. Please check your details.';
          errBox.style.display = 'block';
          submitBtn.disabled = false;
          submitBtn.textContent = mode === 'signin' ? 'Sign In' : 'Create Account & Continue';
          return;
        }

        if (data && data.redirect && data.url) {
          window.location.href = data.url;
        } else if (oauthSearch && oauthSearch.includes('client_id=')) {
          window.location.href = '/api/auth/oauth2/authorize' + oauthSearch;
        } else {
          window.location.href = '/invitations';
        }
      } catch {
        errBox.textContent = 'Network error. Please try again.';
        errBox.style.display = 'block';
        submitBtn.disabled = false;
        submitBtn.textContent = mode === 'signin' ? 'Sign In' : 'Create Account & Continue';
      }
    });

    document.getElementById('sso-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errBox = document.getElementById('error');
      errBox.style.display = 'none';

      const domain = document.getElementById('sso-domain').value.trim().toLowerCase();
      if (!domain) {
        errBox.textContent = 'Enter your company SSO domain (for example, acme.com).';
        errBox.style.display = 'block';
        return;
      }

      const callbackURL =
        oauthSearch && oauthSearch.includes('client_id=')
          ? '/api/auth/oauth2/authorize' + oauthSearch
          : '/invitations';

      try {
        const res = await fetch('/api/auth/sign-in/sso', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ domain, callbackURL }),
          credentials: 'include'
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.url) {
          errBox.textContent = data.message || data.error || 'No verified SSO provider is configured for that domain.';
          errBox.style.display = 'block';
          return;
        }

        window.location.href = data.url;
      } catch {
        errBox.textContent = 'Network error starting SSO sign-in.';
        errBox.style.display = 'block';
      }
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderConsentPage(searchParams: URLSearchParams): Response {
  const clientId = searchParams.get("client_id") || "MCP Client";
  const scope = searchParams.get("scope") || "openid profile email";
  const scopes = scope.split(/\s+/).filter(Boolean);

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Authorize Access — Stockroom MCP</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; padding: 1rem; }
    .card { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 2rem; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.5rem; font-size: 1.3rem; }
    p { color: #cbd5e1; font-size: 0.92rem; line-height: 1.5; }
    .client { background: #0f172a; padding: 0.6rem 0.85rem; border-radius: 8px; border: 1px solid #334155; font-family: monospace; font-size: 0.82rem; word-break: break-all; margin: 0.75rem 0 1.25rem; color: #93c5fd; }
    ul { padding-left: 1.2rem; margin: 0.5rem 0 1.25rem; color: #cbd5e1; font-size: 0.9rem; }
    li { margin-bottom: 0.35rem; }
    label { display: block; font-size: 0.85rem; margin-bottom: 0.35rem; color: #cbd5e1; font-weight: 600; }
    select { width: 100%; box-sizing: border-box; padding: 0.65rem 0.75rem; margin-bottom: 1.25rem; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #f8fafc; font-size: 0.92rem; }
    .actions { display: flex; gap: 0.75rem; }
    button { flex: 1; padding: 0.75rem; border-radius: 8px; font-weight: 600; font-size: 0.95rem; cursor: pointer; border: 1px solid transparent; }
    .allow { background: #22c55e; color: #052e16; }
    .allow:hover { background: #16a34a; color: white; }
    .deny { background: transparent; border-color: #475569; color: #cbd5e1; }
    .deny:hover { background: #334155; }
    .error { background: rgba(239,68,68,0.15); border: 1px solid #ef4444; color: #fca5a5; padding: 0.65rem; border-radius: 8px; font-size: 0.85rem; margin-bottom: 1rem; display: none; }
    .links { margin-top: 1rem; display: flex; justify-content: space-between; font-size: 0.84rem; }
    .links a { color: #93c5fd; text-decoration: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize MCP Access</h1>
    <p>The following AI client is requesting access to your Stockroom company workspace:</p>
    <div class="client">${escapeHtml(clientId)}</div>

    <div id="company-picker" style="display: none;">
      <label for="company-select">Select Company Workspace</label>
      <select id="company-select"></select>
    </div>

    <p id="signed-in-bar" style="font-size: 0.84rem; color: #94a3b8; margin-top: -0.5rem;">Signed in session active</p>

    <p><strong>Requested permissions:</strong></p>
    <ul>
      ${scopes.map((s) => `<li><code>${escapeHtml(s)}</code></li>`).join("")}
    </ul>
    <div id="error" class="error"></div>
    <div class="actions">
      <button type="button" class="deny" onclick="respond(false)">Deny</button>
      <button type="button" class="allow" onclick="respond(true)">Allow Access</button>
    </div>
    <div class="links">
      <a href="/invitations">Pending invitations</a>
      <a id="switch-link" href="/logout" onclick="switchAccount(event)">Switch account / Sign out</a>
    </div>
  </div>

  <script>
    const requestedScope = ${JSON.stringify(scope)};
    document.getElementById('switch-link').href = '/logout' + window.location.search;

    async function switchAccount(e) {
      e.preventDefault();
      try {
        await fetch('/api/auth/sign-out', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: '{}'
        });
      } catch {
        // Fallback to /logout cookie clear
      }
      window.location.href = '/logout' + window.location.search;
    }

    (async function loadCompanies() {
      try {
        const sRes = await fetch('/api/auth/get-session', { credentials: 'include' });
        const sess = await sRes.json().catch(() => null);
        if (sess && sess.user && (sess.user.email || sess.user.name)) {
          document.getElementById('signed-in-bar').textContent = 'Signed in as: ' + (sess.user.email || sess.user.name);
        }

        const res = await fetch('/api/tenant/my-companies', { credentials: 'include' });
        if (!res.ok) return;
        const data = await res.json();
        if (Array.isArray(data.companies) && data.companies.length > 0) {
          const select = document.getElementById('company-select');
          for (const c of data.companies) {
            const opt = document.createElement('option');
            opt.value = c.organizationId;
            opt.textContent = c.name + ' (' + c.role + ', ' + c.tier + ')';
            if (c.organizationId === data.activeOrganizationId) opt.selected = true;
            select.appendChild(opt);
          }
          document.getElementById('company-picker').style.display = 'block';
        }
      } catch {
        // Picker remains hidden cleanly if unauthenticated or single default
      }
    })();

    async function respond(accept) {
      const errBox = document.getElementById('error');
      errBox.style.display = 'none';
      try {
        const select = document.getElementById('company-select');
        if (accept && select && select.value) {
          await fetch('/api/auth/organization/set-active', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ organizationId: select.value })
          });
        }

        const res = await fetch('/api/auth/oauth2/consent', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            accept,
            scope: requestedScope,
            oauth_query: window.location.search.startsWith('?')
              ? window.location.search.slice(1)
              : window.location.search
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          errBox.textContent = data.message || data.error || 'Could not complete consent.';
          errBox.style.display = 'block';
          return;
        }
        const nextUrl = data.redirectURI || data.url || data.redirect_uri;
        if (nextUrl) {
          window.location.href = nextUrl;
        } else {
          errBox.textContent = 'Consent saved, but no redirect URL was returned.';
          errBox.style.display = 'block';
        }
      } catch {
        errBox.textContent = 'Network error. Please try again.';
        errBox.style.display = 'block';
      }
    }
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderInvitationsPage(): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Company Invitations — Stockroom MCP</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; padding: 1rem; }
    .card { width: 100%; max-width: 480px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 2rem; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.5rem; font-size: 1.3rem; }
    p { color: #cbd5e1; font-size: 0.9rem; line-height: 1.5; }
    .item { border: 1px solid #334155; background: #0f172a; border-radius: 10px; padding: 0.85rem 1rem; margin-bottom: 0.75rem; display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
    button { padding: 0.55rem 0.9rem; border-radius: 8px; border: none; background: #22c55e; color: #052e16; font-weight: 600; cursor: pointer; }
    .msg { padding: 0.65rem; border-radius: 8px; font-size: 0.85rem; margin-bottom: 1rem; display: none; }
    .err { background: rgba(239,68,68,0.15); border: 1px solid #ef4444; color: #fca5a5; }
    .ok { background: rgba(34,197,94,0.15); border: 1px solid #22c55e; color: #86efac; }
    a { color: #93c5fd; font-size: 0.85rem; text-decoration: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Pending Company Invitations</h1>
    <p>This server sends no email. Only a signed-in user whose <strong>verified email</strong> matches a pending invitation can accept it here.</p>
    <div id="status-msg" class="msg"></div>
    <div id="list"><p>Loading invitations...</p></div>
    <div style="margin-top: 1rem; display: flex; justify-content: space-between;">
      <a href="/login">Sign in / Switch user</a>
      <a href="/health">Server health</a>
    </div>
  </div>
  <script>
    async function load() {
      const box = document.getElementById('list');
      const msg = document.getElementById('status-msg');
      const res = await fetch('/api/tenant/my-invitations', { credentials: 'include' });
      if (res.status === 401) {
        const p = document.createElement('p');
        p.append('Please ');
        const a = document.createElement('a');
        a.href = '/login';
        a.textContent = 'sign in';
        p.append(a, ' first to view invitations for your email.');
        box.replaceChildren(p);
        return;
      }
      const data = await res.json();
      if (!data.emailVerified) {
        msg.className = 'msg err';
        msg.textContent = 'Your email is not verified yet. Only users with a verified email can accept invitations.';
        msg.style.display = 'block';
      }
      if (!data.invitations || data.invitations.length === 0) {
        const p = document.createElement('p');
        p.textContent = 'No pending invitations found for ' + (data.email || '') + '.';
        box.replaceChildren(p);
        return;
      }
      box.replaceChildren();
      for (const inv of data.invitations) {
        const div = document.createElement('div');
        div.className = 'item';
        const info = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = inv.organizationName || '';
        const br = document.createElement('br');
        const small = document.createElement('small');
        small.textContent = 'Role: ' + (inv.role || 'member');
        info.append(strong, br, small);
        const btn = document.createElement('button');
        btn.textContent = 'Accept';
        btn.onclick = () => acceptInv(inv.id);
        div.append(info, btn);
        box.appendChild(div);
      }
    }

    async function acceptInv(invitationId) {
      const msg = document.getElementById('status-msg');
      msg.style.display = 'none';
      const res = await fetch('/api/tenant/accept-invitation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ invitationId })
      });
      const data = await res.json().catch(() => ({}));
      msg.className = res.ok ? 'msg ok' : 'msg err';
      msg.textContent = res.ok ? 'Invitation accepted! Reconnect Claude or ChatGPT to use this company.' : (data.error || 'Could not accept invitation.');
      msg.style.display = 'block';
      if (res.ok) load();
    }

    load();
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
