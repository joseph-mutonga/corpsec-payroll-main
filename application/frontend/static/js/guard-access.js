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

window.toggleActivationPw = function (inputId, btnEl) {
  const inp = document.getElementById(inputId);
  if (!inp) return;
  const toShow = inp.type === 'password';
  inp.type = toShow ? 'text' : 'password';
  if (btnEl) btnEl.textContent = toShow ? 'Hide' : 'Show';
};

async function initGuardAccessVerification() {
  const rawToken = extractAccessTokenFromUrl();
  const subEl = document.getElementById('ga-subtitle');
  const infoCard = document.getElementById('ga-guard-info-card');
  const form = document.getElementById('ga-activation-form');
  const fallback = document.getElementById('ga-fallback-actions');

  if (!rawToken) {
    if (subEl) subEl.textContent = 'Activation link token missing.';
    showAccessAlert('Invalid activation URL. Please open the full personal link sent by your supervisor.');
    if (fallback) fallback.style.display = 'block';
    return;
  }

  try {
    const res = await fetch(`${GUARD_ACCESS_API}/guard-access/verify-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.valid) {
      if (subEl) subEl.textContent = 'Unable to validate this activation link.';
      showAccessAlert(data.detail || 'This guard activation link is invalid, expired, revoked, or already used.');
      if (fallback) fallback.style.display = 'block';
      return;
    }

    if (subEl) {
      subEl.textContent = 'Verify your registered phone number and create your personal password to activate your Guard Dashboard.';
    }
    const gName = document.getElementById('ga-guard-name');
    const gNum = document.getElementById('ga-guard-number');
    const gSite = document.getElementById('ga-guard-site');
    if (gName) gName.textContent = data.guard_name || '—';
    if (gNum) gNum.textContent = data.employee_number || '—';
    if (gSite) gSite.textContent = `${data.site_name || 'Assigned Site'} • ${data.shift_name || 'Shift'}`;

    if (infoCard) infoCard.style.display = 'block';
    if (form) form.style.display = 'block';
  } catch (err) {
    if (subEl) subEl.textContent = 'Connection error.';
    showAccessAlert('Could not connect to CorpSec server. Check your internet connection and retry.');
    if (fallback) fallback.style.display = 'block';
  }
}

window.handleGuardLinkActivation = async function (event) {
  if (event) event.preventDefault();
  showAccessAlert(null);

  const rawToken = extractAccessTokenFromUrl();
  const phone = (document.getElementById('ga-verify-phone')?.value || '').trim();
  const newPassword = document.getElementById('ga-new-password')?.value || '';
  const confirmPassword = document.getElementById('ga-confirm-password')?.value || '';
  const btn = document.getElementById('ga-submit-btn');

  if (newPassword.length < 6) {
    showAccessAlert('Password must be at least 6 characters long.');
    return;
  }
  if (newPassword !== confirmPassword) {
    showAccessAlert('New password and confirmation do not match.');
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Activating Account...';
  }

  try {
    const res = await fetch(`${GUARD_ACCESS_API}/guard-access/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: rawToken,
        phone,
        new_password: newPassword,
        confirm_password: confirmPassword,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      showAccessAlert(data.detail || 'Activation failed. Check your registered phone number and try again.');
      return;
    }

    sessionStorage.setItem('guard_auth_token', data.access_token);
    localStorage.setItem('guard_auth_token', data.access_token);
    sessionStorage.setItem('guard_user', JSON.stringify(data));
    localStorage.setItem('guard_user', JSON.stringify(data));

    showAccessAlert('Account activated! Redirecting to your Guard Dashboard...', 'success');
    setTimeout(() => {
      window.location.replace('/portal');
    }, 650);
  } catch (err) {
    showAccessAlert('Network error during activation. Please retry.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Activate Account & Open Guard Portal';
    }
  }
};

document.addEventListener('DOMContentLoaded', initGuardAccessVerification);
