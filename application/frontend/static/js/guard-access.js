const GUARD_ACCESS_API = '/api/v1';

function extractAccessTokenFromUrl() {
  const pathParts = (window.location.pathname || '').split('/').filter(Boolean);
  const idx = pathParts.indexOf('guard-access');
  if (idx >= 0 && pathParts.length > idx + 1) {
    return decodeURIComponent(pathParts[idx + 1] || '').trim();
  }
  const params = new URLSearchParams(window.location.search || '');
  return (params.get('token') || '').trim();
}

function showAccessAlert(msg, kind = 'danger') {
  const box = document.getElementById('ga-status-box');
  if (!box) return;
  if (!msg) {
    box.style.display = 'none';
    box.textContent = '';
    return;
  }
  if (kind === 'success') {
    box.style.background = 'rgba(16, 185, 129, 0.14)';
    box.style.border = '1px solid #10B981';
    box.style.color = '#A7F3D0';
  } else {
    box.style.background = 'rgba(239, 68, 68, 0.14)';
    box.style.border = '1px solid #EF4444';
    box.style.color = '#FCA5A5';
  }
  box.style.display = 'block';
  box.textContent = msg;
}

function persistGuardSessionAndEnterPortal(data) {
  data.must_change_password = false;
  data.terms_accepted = true;
  sessionStorage.setItem('guard_auth_token', data.access_token);
  localStorage.setItem('guard_auth_token', data.access_token);
  sessionStorage.setItem('guard_user', JSON.stringify(data));
  localStorage.setItem('guard_user', JSON.stringify(data));
  window.location.replace('/portal');
}

function renderAndBindTermsView(rawToken) {
  const loadingView = document.getElementById('ga-loading-view');
  const termsView = document.getElementById('ga-terms-view');
  const scrollBox = document.getElementById('ga-terms-scroll-box');
  const promptEl = document.getElementById('ga-terms-prompt');
  const btnAccept = document.getElementById('btn-ga-accept');
  const btnDecline = document.getElementById('btn-ga-decline');

  if (loadingView) loadingView.style.display = 'none';
  if (termsView) termsView.style.display = 'block';

  if (scrollBox && window.CORPSEC_GUARD_TERMS && typeof window.CORPSEC_GUARD_TERMS.renderHtml === 'function') {
    scrollBox.innerHTML = window.CORPSEC_GUARD_TERMS.renderHtml();
  }

  if (btnAccept) {
    btnAccept.disabled = false;
  }
  if (promptEl) {
    promptEl.textContent = 'You may now accept or decline.';
    promptEl.style.color = '#CBD5E1';
  }

  if (btnDecline) {
    btnDecline.onclick = () => {
      // Remain on the Terms page and do nothing (clear any unaccepted token/session)
      try {
        sessionStorage.removeItem('guard_auth_token');
        sessionStorage.removeItem('guard_user');
        localStorage.removeItem('guard_auth_token');
        localStorage.removeItem('guard_user');
      } catch (e) {}
      showAccessAlert('You declined the Terms and Conditions. You cannot enter the Guard Portal without accepting.', 'danger');
    };
  }

  if (btnAccept) {
    btnAccept.onclick = async () => {
      btnAccept.disabled = true;
      btnAccept.textContent = 'Opening Portal...';
      showAccessAlert('');
      try {
        const res = await fetch(`${GUARD_ACCESS_API}/guard-access/accept-terms`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: rawToken,
            accepted: true,
            terms_version: window.CORPSEC_GUARD_TERMS ? window.CORPSEC_GUARD_TERMS.version : '2026-12-03-v1',
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.access_token) {
          showAccessAlert('Terms accepted. Opening your Guard Dashboard...', 'success');
          persistGuardSessionAndEnterPortal(data);
          return;
        }
        btnAccept.disabled = false;
        btnAccept.textContent = 'I Accept';
        showAccessAlert(data.detail || 'Could not record acceptance. Please retry.');
      } catch (e) {
        btnAccept.disabled = false;
        btnAccept.textContent = 'I Accept';
        showAccessAlert('Connection error. Please check your internet and retry.');
      }
    };
  }
}

async function initDirectGuardPortalAccess() {
  const rawToken = extractAccessTokenFromUrl();
  const subEl = document.getElementById('ga-subtitle');
  const fallback = document.getElementById('ga-fallback-actions');

  if (!rawToken) {
    if (subEl) subEl.textContent = 'Access link token missing.';
    showAccessAlert('Invalid guard link. Please open the full personal link sent by your supervisor.');
    if (fallback) fallback.style.display = 'block';
    return;
  }

  try {
    const verifyRes = await fetch(`${GUARD_ACCESS_API}/guard-access/verify-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken }),
    });
    const verifyData = await verifyRes.json().catch(() => ({}));

    if (!verifyRes.ok) {
      if (subEl) subEl.textContent = 'Unable to open Guard Portal with this link.';
      showAccessAlert(verifyData.detail || 'This personal guard link is invalid or revoked.');
      if (fallback) fallback.style.display = 'block';
      return;
    }

    // First-time link open (or unaccepted terms): show full Terms & Conditions before allowing entry
    if (!verifyData.terms_accepted) {
      renderAndBindTermsView(rawToken);
      return;
    }

    // Returning guard who already accepted: enter directly into Guard Portal
    if (subEl) {
      subEl.textContent = `Welcome ${verifyData.guard_name || 'Guard'}! Opening your Guard Dashboard...`;
    }
    const loginRes = await fetch(`${GUARD_ACCESS_API}/guard-access/direct-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken }),
    });
    const loginData = await loginRes.json().catch(() => ({}));

    if (loginRes.ok && loginData.access_token) {
      showAccessAlert('Signed in to your Guard Portal account. Redirecting...', 'success');
      persistGuardSessionAndEnterPortal(loginData);
      return;
    }

    if (loginRes.status === 403 && loginRes.headers.get('X-Terms-Acceptance-Required') === 'true') {
      renderAndBindTermsView(rawToken);
      return;
    }

    if (subEl) subEl.textContent = 'Unable to open Guard Portal with this link.';
    showAccessAlert(loginData.detail || 'This personal guard link is invalid or revoked.');
    if (fallback) fallback.style.display = 'block';
  } catch (err) {
    if (subEl) subEl.textContent = 'Connection error.';
    showAccessAlert('Could not connect to CorpSec server. Check your internet connection and retry.');
    if (fallback) fallback.style.display = 'block';
  }
}

document.addEventListener('DOMContentLoaded', initDirectGuardPortalAccess);
