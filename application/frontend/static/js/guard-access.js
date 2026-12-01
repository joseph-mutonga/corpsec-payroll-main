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
  box.className = kind === 'success' ? 'alert-banner alert-success' : 'alert-banner alert-danger';
  box.style.display = 'block';
  box.textContent = msg;
}

async function hasActiveGuardPortalSession() {
  const existingToken = sessionStorage.getItem('guard_auth_token') || localStorage.getItem('guard_auth_token');
  if (!existingToken) return false;
  try {
    const res = await fetch(`${GUARD_ACCESS_API}/auth/me`, {
      headers: { 'Authorization': `Bearer ${existingToken}` },
    });
    if (!res.ok) return false;
    const me = await res.json().catch(() => null);
    return Boolean(me && (me.role || '').toUpperCase() === 'GUARD');
  } catch (e) {
    return false;
  }
}

async function initDirectGuardPortalAccess() {
  const rawToken = extractAccessTokenFromUrl();
  const subEl = document.getElementById('ga-subtitle');
  const fallback = document.getElementById('ga-fallback-actions');

  if (!rawToken) {
    if (await hasActiveGuardPortalSession()) {
      window.location.replace('/portal');
      return;
    }
    if (subEl) subEl.textContent = 'Access link token missing.';
    showAccessAlert('Invalid guard link. Please open the full personal link sent by your supervisor.');
    if (fallback) fallback.style.display = 'block';
    return;
  }

  try {
    const res = await fetch(`${GUARD_ACCESS_API}/guard-access/direct-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken }),
    });
    const data = await res.json().catch(() => ({}));

    if (res.ok && data.access_token) {
      sessionStorage.setItem('guard_auth_token', data.access_token);
      localStorage.setItem('guard_auth_token', data.access_token);
      sessionStorage.setItem('guard_user', JSON.stringify(data));
      localStorage.setItem('guard_user', JSON.stringify(data));

      if (subEl) {
        subEl.textContent = `Welcome ${data.full_name || 'Guard'}! Redirecting straight to Guard Portal...`;
      }
      showAccessAlert('Account ready! Opening your Guard Dashboard...', 'success');
      window.location.replace('/portal');
      return;
    }

    // If link was already consumed in this same browser and Guard Portal session is active, proceed to /portal
    if (res.status === 410 && (await hasActiveGuardPortalSession())) {
      window.location.replace('/portal');
      return;
    }

    if (subEl) subEl.textContent = 'Unable to open Guard Portal with this link.';
    showAccessAlert(data.detail || 'This guard link is invalid, expired, revoked, or already used.');
    if (fallback) fallback.style.display = 'block';
  } catch (err) {
    if (subEl) subEl.textContent = 'Connection error.';
    showAccessAlert('Could not connect to CorpSec server. Check your internet connection and retry.');
    if (fallback) fallback.style.display = 'block';
  }
}

document.addEventListener('DOMContentLoaded', initDirectGuardPortalAccess);
